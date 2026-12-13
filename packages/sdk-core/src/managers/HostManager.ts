// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Host Manager with Model Governance Support
 *
 * Manages host/node operations with model validation and registration
 */

import { ethers, Contract, Provider, Signer, isAddress } from 'ethers';
import {
  HostInfo,
  HostMetadata,
  ModelSpec,
  ModelPricing
} from '../types/models';
import {
  ModelNotApprovedError,
  InvalidModelIdError,
  ModelRegistryError,
  ModelValidationError
} from '../errors/model-errors';
import { PricingValidationError } from '../errors/pricing-errors';
import { SDKError } from '../errors';
import { ContractManager } from '../contracts/ContractManager';
import { ModelManager } from './ModelManager';
import { HostDiscoveryService } from '../services/HostDiscoveryService';
// Import the Upgradeable NodeRegistry ABI directly
import NodeRegistryABI from '../contracts/abis/NodeRegistryWithModelsUpgradeable-CLIENT-ABI.json';
import * as secp from '@noble/secp256k1';
import { bytesToHex, hexToBytes, toCompressedPub } from '../crypto/utilities';
import { requestHostPublicKey } from './HostKeyRecovery';
import { getWebSearchCapabilitiesFromHost } from '../utils/host-web-search-capabilities';
import type { WebSearchCapabilities } from '../types/web-search.types';
import { getImageGenerationCapabilitiesFromHost } from '../utils/host-image-generation-capabilities';
import type { ImageGenerationCapabilities } from '../types/image-generation.types';
import { RegionPolicy, REGION_GATE_CODES } from '../utils/region-policy';
import { readImageInputSupport, type ImageInputSupport } from '../utils/host-image-input';
import { readToolCallingSupport } from '../utils/host-tool-calling';
import type { ToolCallingSupport } from '../types/tool-calling.types';
import { readHostHistorySettings, type HostHistorySettings } from '../utils/host-history-settings';
import { mapWithConcurrency, DISCOVERY_CONCURRENCY } from '../utils/concurrency';

import type { FindHostsOptions } from '../interfaces/IHostManager';

/**
 * Pricing constants for host registration - DUAL PRICING
 * Exported for use in host-cli and other consumers
 *
 * PRICE_PRECISION=1000: All prices are stored with a 1000x multiplier
 * to support sub-$1/million token pricing for budget AI models.
 *
 * Conversion: pricePerToken = USD_per_million * 1000
 * Examples:
 *   - $0.06/million (Llama 3.2 3B) → pricePerToken = 60
 *   - $5/million → pricePerToken = 5000
 *   - $10/million → pricePerToken = 10000
 */
export const PRICE_PRECISION = 1000n;

// Native token pricing (ETH/BNB) - with PRICE_PRECISION
export const MIN_PRICE_NATIVE = 227_273n;                    // ~$0.001/million @ $4400 ETH
export const MAX_PRICE_NATIVE = 22_727_272_727_273_000n;     // ~$100,000/million @ $4400 ETH
export const DEFAULT_PRICE_NATIVE = '3000000';               // ~$0.013/million @ $4400 ETH

// Stablecoin pricing (USDC) - with PRICE_PRECISION
export const MIN_PRICE_STABLE = 1n;                          // $0.001 per million tokens
export const MAX_PRICE_STABLE = 100_000_000n;                // $100,000 per million tokens
export const DEFAULT_PRICE_STABLE = '5000';                  // $5/million (5 * 1000)

// Legacy constants (for backward compatibility - point to new values)
export const MIN_PRICE_PER_TOKEN = MIN_PRICE_STABLE;
export const MAX_PRICE_PER_TOKEN = MAX_PRICE_STABLE;
export const DEFAULT_PRICE_PER_TOKEN = DEFAULT_PRICE_STABLE;
export const DEFAULT_PRICE_PER_TOKEN_NUMBER = 5000;

/**
 * Host registration parameters with model validation and DUAL pricing
 */
export interface HostRegistrationWithModels {
  metadata: HostMetadata;
  apiUrl: string;
  supportedModels: ModelSpec[];
  minPricePerTokenNative: string;    // Minimum price for ETH/BNB (wei)
  minPricePerTokenStable: string;    // Minimum price for USDC (raw)
  stableTokenAddress?: string;       // Optional USDC address for setModelTokenPricing (auto-resolved from ContractManager if omitted)
}

/**
 * Whether a host's own access rule admits `account` (1.39.51 P1; the payment service's rule, which stays the authority):
 * - no `access` key, or { mode: 'public' }: public;
 * - { mode: 'private', accounts: [...] }: only those accounts, compared without regard to letter case;
 * - any other shape: private with nobody listed.
 * With no account signed in, a private host admits nobody.
 */
export function hostAdmits(metadata: { access?: unknown } | undefined, account: string | undefined): boolean {
  if (typeof metadata !== 'object' || metadata === null || !('access' in metadata)) return true;   // no rule (round 2: never a crash)
  const access = metadata.access as any;
  if (typeof access !== 'object' || access === null || Array.isArray(access)) return false;
  if (access.mode === 'public') return true;
  if (access.mode !== 'private' || !Array.isArray(access.accounts) || typeof account !== 'string') return false;
  const me = account.toLowerCase();
  return access.accounts.some((a: unknown) => typeof a === 'string' && a.toLowerCase() === me);
}

/** What a host offers when the SDK will not search there (a storage region, 1.39.27). */
const NO_WEB_SEARCH: WebSearchCapabilities = {
  supportsWebSearch: false, supportsInferenceSearch: false, supportsStreamingSearch: false, supportsWebSocketSearch: false,
  provider: null, rateLimitPerMinute: 0,
};

export class HostManager {
  /** The storage region's host gate (1.39.27): Global (unrestricted) until the SDK installs its region's. */
  private regionPolicy: RegionPolicy = new RegionPolicy('global');
  /** The SessionManager's endpoint transform: its output for a listed origin is a listed host too (1.39.27). */
  private regionTransform?: (url: string) => string;
  private contractManager: ContractManager;
  private modelManager: ModelManager;
  private nodeRegistry?: Contract;
  /**
   * Provider-bound NodeRegistry used for every eth_call. Kept separate from
   * `nodeRegistry` so reads leave through the configured JSON-RPC endpoint
   * instead of the injected wallet, which rate-limits dapps under the read
   * volume that model/host discovery generates.
   */
  private nodeRegistryRead!: Contract;
  private readProvider?: Provider;
  private readProviderSource: 'rpcUrl' | 'wallet' = 'wallet';
  private signer?: Signer;
  private initialized = false;
  private nodeRegistryAddress?: string;
  private discoveryService?: HostDiscoveryService;
  private fabTokenAddress?: string;
  private hostEarningsAddress?: string;
  private publicKeyCache: Map<string, string> = new Map();

  constructor(
    signer: Signer,
    nodeRegistryAddress: string,
    modelManager: ModelManager,
    fabTokenAddress?: string,
    hostEarningsAddress?: string,
    contractManager?: any,
    readProvider?: Provider
  ) {
    if (!isAddress(nodeRegistryAddress)) {
      throw new ModelRegistryError(
        'Invalid node registry address',
        nodeRegistryAddress
      );
    }

    this.signer = signer;
    this.nodeRegistryAddress = nodeRegistryAddress;
    this.modelManager = modelManager;
    this.fabTokenAddress = fabTokenAddress;
    this.hostEarningsAddress = hostEarningsAddress;
    this.contractManager = contractManager;

    // Initialize contract with full NodeRegistryWithModels ABI
    if (Array.isArray(NodeRegistryABI) && NodeRegistryABI.length > 0) {
      // Count function entries
      const funcs = NodeRegistryABI.filter((item: any) => item.type === 'function');
    } else {
      console.error('NodeRegistryABI is NOT a valid array:', NodeRegistryABI);
    }

    const writeContract = new Contract(
      nodeRegistryAddress,
      NodeRegistryABI,
      signer
    );
    this.nodeRegistry = writeContract;

    // Reads ride `readProvider` when one is supplied; writes always ride the
    // signer. Without a read provider both fall back to the signer, which is
    // the pre-split behaviour — say so rather than let it degrade quietly.
    this.readProvider = readProvider;
    this.readProviderSource = readProvider ? 'rpcUrl' : 'wallet';
    if (readProvider) {
      this.nodeRegistryRead = new Contract(
        nodeRegistryAddress,
        NodeRegistryABI,
        readProvider
      );
    } else {
      this.nodeRegistryRead = writeContract;
      console.warn(
        '[HostManager] No read provider supplied: contract reads will go through ' +
        'the signer\'s provider (the wallet). Host and model discovery can then be ' +
        'rate-limited by the wallet and bypasses the configured rpcUrl. Pass a ' +
        'readProvider built from rpcUrl to route reads off the wallet.'
      );
    }

    // Verify the contract interface is loaded
    if (this.nodeRegistry.interface) {

      // In ethers v6, use fragments to count functions
      const functionFragments = this.nodeRegistry.interface.fragments.filter((f: any) => f.type === 'function');

      // Test if registerNode function exists
      try {
        const registerNodeFunc = this.nodeRegistry.interface.getFunction('registerNode');
      } catch (e) {
        console.error('registerNode not found:', e.message);
      }
    } else {
      console.error('Failed to initialize contract interface');
    }
  }

  /**
   * Where contract reads are actually going. `'wallet'` means they ride the
   * signer's provider, which is observable rather than something to be
   * rediscovered from a rate-limit message.
   */
  getReadProviderSource(): 'rpcUrl' | 'wallet' {
    return this.readProviderSource;
  }

  /**
   * The provider serving contract reads, if one was supplied.
   */
  getReadProvider(): Provider | undefined {
    return this.readProvider;
  }

  /**
   * Initialize the enhanced host manager
   */
  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    await this.modelManager.initialize();

    // Initialize discovery service on the read provider — its calls are all
    // eth_call and must not ride the wallet.
    const provider = this.readProvider ?? this.signer?.provider;
    if (provider && this.nodeRegistryAddress) {
      this.discoveryService = new HostDiscoveryService(
        this.nodeRegistryAddress,
        provider
      );
      // HostDiscoveryService doesn't need initialization - it's ready to use
    }

    this.initialized = true;
  }

  /**
   * Register a host with validated models
   */
  async registerHostWithModels(request: HostRegistrationWithModels): Promise<string> {
    if (!this.initialized || !this.signer || !this.nodeRegistry) {
      throw new SDKError('HostManager not initialized', 'HOST_NOT_INITIALIZED');
    }

    try {
      // Validate all models are approved
      const modelIds: string[] = [];

      for (const model of request.supportedModels) {
        const modelId = await this.modelManager.getModelId(model.repo, model.file);
        const isApproved = await this.modelManager.isModelApproved(modelId);

        if (!isApproved) {
          throw new ModelNotApprovedError(modelId, model.repo, model.file);
        }

        modelIds.push(modelId);
      }

      // Validate metadata structure
      if (!request.metadata.hardware || !request.metadata.hardware.gpu) {
        throw new ModelValidationError(
          'Invalid metadata: hardware configuration required',
          { metadata: request.metadata }
        );
      }

      // Validate DUAL pricing parameters early (before checking registration)
      const priceNativeStr = request.minPricePerTokenNative || DEFAULT_PRICE_NATIVE;
      const priceStableStr = request.minPricePerTokenStable || DEFAULT_PRICE_STABLE;

      const minPriceNative = BigInt(priceNativeStr);
      const minPriceStable = BigInt(priceStableStr);

      // Validate native token pricing range
      if (minPriceNative < MIN_PRICE_NATIVE || minPriceNative > MAX_PRICE_NATIVE) {
        throw new PricingValidationError(
          `minPricePerTokenNative must be between ${MIN_PRICE_NATIVE} and ${MAX_PRICE_NATIVE} wei, got ${minPriceNative}`,
          minPriceNative
        );
      }

      // Validate stablecoin pricing range
      if (minPriceStable < MIN_PRICE_STABLE || minPriceStable > MAX_PRICE_STABLE) {
        throw new PricingValidationError(
          `minPricePerTokenStable must be between ${MIN_PRICE_STABLE} and ${MAX_PRICE_STABLE}, got ${minPriceStable}`,
          minPriceStable
        );
      }

      // Extract public key from wallet for encryption
      let publicKey: string | undefined;

      const privKey = this.signer.privateKey?.replace(/^0x/, '');
      if (privKey) {
        // Direct extraction from private key (works for hardcoded keys)
        const pubKeyBytes = secp.getPublicKey(privKey, true);
        publicKey = bytesToHex(pubKeyBytes);
      } else {
        // Signature-based recovery (works for MetaMask/browser providers)
        const message = 'Fabstir Host Registration Public Key';
        const signature = await this.signer.signMessage(message);

        // Recover public key from signature
        const messageHash = ethers.hashMessage(message);
        const recoveredPubKey = ethers.SigningKey.recoverPublicKey(messageHash, signature);

        // Convert to compressed format (ethers returns uncompressed 0x04... format)
        // Remove 0x prefix and convert to bytes
        const uncompressedBytes = hexToBytes(recoveredPubKey.slice(2));
        const compressedBytes = toCompressedPub(uncompressedBytes);
        publicKey = bytesToHex(compressedBytes);

      }

      // Format metadata as JSON (new requirement)
      const metadataJson = JSON.stringify({
        hardware: {
          gpu: request.metadata.hardware.gpu,
          vram: request.metadata.hardware.vram || 8,
          ram: request.metadata.hardware.ram || 16
        },
        capabilities: request.metadata.capabilities || { streaming: true },
        location: request.metadata.location || 'us-east-1',
        maxConcurrent: request.metadata.maxConcurrent || 5,
        costPerToken: request.metadata.costPerToken || 0.0001,
        publicKey  // Add publicKey to metadata
      });

      // Check if node is already registered
      const signerAddress = await this.signer.getAddress();

      const nodeInfo = await this.nodeRegistryRead['nodes'](signerAddress);
      console.log('Node info from contract:', {
        operator: nodeInfo[0],
        stakedAmount: nodeInfo[1]?.toString(),
        active: nodeInfo[2],
        hasOperator: nodeInfo[0] !== ethers.ZeroAddress
      });

      const isAlreadyRegistered = nodeInfo[0] !== ethers.ZeroAddress; // operator address at index 0

      if (isAlreadyRegistered) {
        throw new ModelRegistryError(
          'Node is already registered. Use updateNodeInfo to modify metadata or addStake to increase stake.',
          this.nodeRegistry?.address
        );
      }

      // Get FAB token contract address
      if (!this.fabTokenAddress) {
        throw new ModelRegistryError(
          'FAB token address not configured',
          this.nodeRegistry?.address
        );
      }

      // Check stake amount (FAB tokens, not ETH)
      const stakeAmount = ethers.parseEther(
        request.metadata.stakeAmount || '1000'
      );

      // Step 1: Create FAB token contract interface

      const fabToken = new Contract(
        this.fabTokenAddress,
        [
          'function approve(address spender, uint256 amount) returns (bool)',
          'function allowance(address owner, address spender) view returns (uint256)',
          'function balanceOf(address account) view returns (uint256)'
        ],
        this.signer
      );

      // Check FAB token balance
      const fabBalance = await fabToken.balanceOf(signerAddress);

      if (fabBalance < stakeAmount) {
        throw new ModelRegistryError(
          `Insufficient FAB balance. Required: ${ethers.formatEther(stakeAmount)}, Available: ${ethers.formatEther(fabBalance)}`,
          this.fabTokenAddress
        );
      }

      // Step 2: Approve FAB tokens for the NodeRegistry contract
      const approveTx = await fabToken.approve(this.nodeRegistryAddress, stakeAmount);
      await approveTx.wait(3); // Wait for 3 confirmations as per CLAUDE.local.md

      // Verify approval
      const allowance = await fabToken.allowance(signerAddress, this.nodeRegistryAddress);

      // Step 3: Register node with models (no ETH value needed, dual pricing validated)

      // Debug: Check if method exists
      if (!this.nodeRegistry || !this.nodeRegistry['registerNode']) {
        console.error('ERROR: registerNode method not found on contract!');
        console.error('Contract address:', this.nodeRegistry?.address || this.nodeRegistry?.target);
        console.error('Available methods:', Object.keys(this.nodeRegistry || {}).filter(k => typeof this.nodeRegistry[k] === 'function'));
        throw new Error('registerNode method not found on NodeRegistry contract');
      }


      // Try to encode the transaction data manually to see what's being sent
      try {
        const encodedData = this.nodeRegistry.interface.encodeFunctionData('registerNode', [
          metadataJson,
          request.apiUrl,
          modelIds,
          minPriceNative,
          minPriceStable
        ]);
      } catch (encodeError) {
        console.error('  ERROR encoding transaction data:', encodeError);
      }

      const tx = await this.nodeRegistry['registerNode'](
        metadataJson,
        request.apiUrl,
        modelIds,
        minPriceNative,  // 4th parameter: native pricing (ETH/BNB)
        minPriceStable,  // 5th parameter: stable pricing (USDC)
        {
          gasLimit: 600000n  // Increased from 500000 to handle registration (~536k gas needed)
        }
      );


      const receipt = await tx.wait(3); // Wait for 3 confirmations

      // NodeRegistryWithModels automatically handles staking during registerNode()
      // No separate stake() call needed

      if (!receipt || receipt.status !== 1) {
        throw new ModelRegistryError(
          'Host registration transaction failed',
          this.nodeRegistry?.address
        );
      }

      // Step 4: Set per-model per-token pricing (Phase 18 — REQUIRED for session creation)
      // Sessions revert if no modelTokenPricing is set for the (model, token) pair
      const stableTokenAddr = request.stableTokenAddress ||
        (this.contractManager?.getContractAddress ? await this.contractManager.getContractAddress('usdcToken').catch(() => null as any) : null);
      if (this.nodeRegistry) {
        for (const modelId of modelIds) {
          // Set native pricing for each model
          const setNativeTx = await this.nodeRegistry['setModelTokenPricing'](
            modelId, ethers.ZeroAddress, minPriceNative, { gasLimit: 100000n }
          );
          await setNativeTx.wait(3);

          // Set stable pricing for each model (if stable token available)
          if (stableTokenAddr) {
            const setStableTx = await this.nodeRegistry['setModelTokenPricing'](
              modelId, stableTokenAddr, minPriceStable, { gasLimit: 100000n }
            );
            await setStableTx.wait(3);
          }
        }
      }

      return receipt.hash;
    } catch (error: any) {
      if (error instanceof ModelNotApprovedError ||
          error instanceof ModelValidationError ||
          error instanceof ModelRegistryError ||
          error instanceof PricingValidationError) {
        throw error;
      }
      throw new ModelRegistryError(
        `Failed to register host: ${error.message}`,
        this.nodeRegistry?.address
      );
    }
  }

  /**
   * Set pricing for a specific model + token pair
   * Phase 18: Replaces setTokenPricing, updatePricingNative, updatePricingStable, setModelPricing
   * @param modelId - Model ID (bytes32 hash)
   * @param tokenAddress - Token address (ethers.ZeroAddress for native ETH/BNB)
   * @param price - Price as string (validated per token type)
   * @returns Transaction hash
   */
  async setModelTokenPricing(modelId: string, tokenAddress: string, price: string): Promise<string> {
    if (!this.initialized) {
      await this.initialize();
    }

    if (!this.signer || !this.nodeRegistry) {
      throw new SDKError('HostManager not initialized', 'HOST_NOT_INITIALIZED');
    }

    // Validate modelId is a bytes32 hash
    if (!modelId.match(/^0x[a-fA-F0-9]{64}$/)) {
      throw new SDKError(
        `Invalid modelId format: ${modelId}. Expected bytes32 hash (0x + 64 hex chars).`,
        'INVALID_MODEL_ID'
      );
    }

    const priceValue = BigInt(price);

    // Validate price range based on token type
    const isNative = tokenAddress === ethers.ZeroAddress;
    if (isNative) {
      if (priceValue < MIN_PRICE_NATIVE || priceValue > MAX_PRICE_NATIVE) {
        throw new PricingValidationError(
          `Native price must be between ${MIN_PRICE_NATIVE} and ${MAX_PRICE_NATIVE} wei, got ${priceValue}`,
          priceValue
        );
      }
    } else {
      if (priceValue < MIN_PRICE_STABLE || priceValue > MAX_PRICE_STABLE) {
        throw new PricingValidationError(
          `Stable price must be between ${MIN_PRICE_STABLE} and ${MAX_PRICE_STABLE}, got ${priceValue}`,
          priceValue
        );
      }
    }

    try {
      const tx = await this.nodeRegistry['setModelTokenPricing'](
        modelId, tokenAddress, priceValue, { gasLimit: 200000n }
      );

      const receipt = await tx.wait(3);

      if (!receipt || receipt.status !== 1) {
        throw new ModelRegistryError(
          'Set model token pricing transaction failed',
          this.nodeRegistry.address
        );
      }

      return receipt.hash;
    } catch (error: any) {
      if (error instanceof PricingValidationError || error instanceof SDKError) {
        throw error;
      }
      throw new ModelRegistryError(
        `Failed to set model token pricing: ${error.message}`,
        this.nodeRegistry?.address
      );
    }
  }

  /**
   * Clear pricing for a specific model + token pair
   * Phase 18: Replaces clearModelPricing (now per-token)
   * @param modelId - Model ID (bytes32 hash)
   * @param tokenAddress - Token address (ethers.ZeroAddress for native ETH/BNB)
   * @returns Transaction hash
   */
  async clearModelTokenPricing(modelId: string, tokenAddress: string): Promise<string> {
    if (!this.initialized) {
      await this.initialize();
    }

    if (!this.signer || !this.nodeRegistry) {
      throw new SDKError('HostManager not initialized', 'HOST_NOT_INITIALIZED');
    }

    // Validate modelId
    if (!modelId.match(/^0x[a-fA-F0-9]{64}$/)) {
      throw new SDKError(
        `Invalid modelId format: ${modelId}. Expected bytes32 hash (0x + 64 hex chars).`,
        'INVALID_MODEL_ID'
      );
    }

    try {
      const tx = await this.nodeRegistry['clearModelTokenPricing'](
        modelId, tokenAddress, { gasLimit: 150000n }
      );

      const receipt = await tx.wait(3);

      if (!receipt || receipt.status !== 1) {
        throw new ModelRegistryError(
          'Clear model token pricing transaction failed',
          this.nodeRegistry.address
        );
      }

      return receipt.hash;
    } catch (error: any) {
      if (error instanceof SDKError) {
        throw error;
      }
      throw new ModelRegistryError(
        `Failed to clear model token pricing: ${error.message}`,
        this.nodeRegistry?.address
      );
    }
  }

  /**
   * Get all hosts supporting a specific model
   */
  /** The signed-in account, read when discovery runs (1.39.51 P1): the smart account in aa-signer sign-in, else the EOA. */
  private accessAccount: () => string | undefined = () => undefined;
  setAccessAccount(account: () => string | undefined): void {
    this.accessAccount = account;
  }

  /** The hosts whose own access rule admits the signed-in account (1.39.51 P1), for discovery with inRegion. */
  private admitted<T extends { metadata?: { access?: unknown } }>(hosts: T[]): T[] {
    const account = this.accessAccount();
    return hosts.filter((h) => hostAdmits(h.metadata, account));
  }

  async findHostsForModel(modelId: string, opts: FindHostsOptions = {}): Promise<HostInfo[]> {
    if (!this.initialized || !this.nodeRegistry) {
      throw new SDKError('HostManager not initialized', 'HOST_NOT_INITIALIZED');
    }
    // A region with no usable host list: its own refusal, before any read — never "no hosts" (1.39.37).
    if (opts.inRegion) this.regionPolicy.assertLoaded('discovery');

    try {
      // Validate model ID format
      if (!this.modelManager.isValidModelId(modelId)) {
        throw new InvalidModelIdError(modelId);
      }

      // Get nodes supporting this model
      const nodeAddresses: string[] = await this.nodeRegistryRead['getNodesForModel'](modelId);
      console.log(`[HostManager] findHostsForModel: modelId=${modelId}, found ${nodeAddresses.length} nodes:`, nodeAddresses);

      // Each host's full info, read in parallel, bounded (1.39.33). A host whose read fails is skipped, as before.
      const read = await mapWithConcurrency(nodeAddresses, DISCOVERY_CONCURRENCY, (address) =>
        (this.nodeRegistryRead['getNodeFullInfo'](address) as Promise<any>).then(
          (info) => this.hostInfoFrom(address, info),
          (error) => {
            console.warn(`[HostManager] Failed to get info for host ${address}, skipping:`, error);
            return null;
          },
        ));
      let hosts = read.filter((h): h is HostInfo => h !== null);

      // Phase 18: Filter out hosts without valid model-token pricing
      // and populate minPricePerTokenStable with the actual per-model USDC price
      const usdcAddr = this.contractManager?.getContractAddress
        ? await this.contractManager.getContractAddress('usdcToken').catch(() => null as any)
        : null;
      if (usdcAddr) {
        const priced = await mapWithConcurrency(hosts, DISCOVERY_CONCURRENCY, async (host) => {
          try {
            // Override node-level registration price with actual per-model USDC price
            host.minPricePerTokenStable = await this.nodeRegistryRead['getModelPricing'](host.address, modelId, usdcAddr);
            return host;
          } catch {
            console.warn(`[HostManager] Host ${host.address} has no model pricing for ${modelId}, excluding from results`);
            return null;
          }
        });
        hosts = priced.filter((h): h is HostInfo => h !== null);
      }

      // In a storage region, only the hosts a session may use there (1.39.33 A4); Global keeps all. The list is read
      // again here: one that expired during the reads is its own refusal, never "no hosts" (1.39.37).
      return opts.inRegion ? this.admitted(this.regionPolicy.filterLoaded('discovery', hosts, this.regionTransform)) : hosts;
    } catch (error: any) {
      if (REGION_GATE_CODES.has(error?.code)) throw error;
      throw new SDKError(`Failed to find hosts for model: ${error.message}`, 'DISCOVERY_ERROR', error);
    }
  }

  /**
   * The hosts of many models at once (1.39.33 B1): `getAllActiveNodes`, then per active host its full info (which lists
   * its models) and its per-model USDC prices (`getHostModelPrices`) — 1 + 2 × hosts reads, however many models. Only
   * ACTIVE hosts count (an inactive one cannot take a session; `findHostsForModel` follows `getNodesForModel` and does
   * not check). Otherwise the same rule as `findHostsForModel`: a host counts for a model it lists and has a price for
   * (no price, or 0, is what `getModelPricing`'s revert means), once even if it lists the model twice, and a host whose
   * reads fail is skipped. Checked live on testnet: the same hosts and prices for every model. Every given id has an
   * entry, `[]` when none serves it. `inRegion`: only the hosts the storage region allows.
   */
  async findHostsForModels(modelIds: readonly string[], opts: FindHostsOptions = {}): Promise<Map<string, HostInfo[]>> {
    if (!this.initialized || !this.nodeRegistry) {
      throw new SDKError('HostManager not initialized', 'HOST_NOT_INITIALIZED');
    }
    // A region with no usable host list: its own refusal, before any read — never "no hosts" (1.39.37).
    if (opts.inRegion) this.regionPolicy.assertLoaded('discovery');
    try {
      for (const id of modelIds) {
        if (!this.modelManager.isValidModelId(id)) throw new InvalidModelIdError(id);
      }
      if (modelIds.length === 0) return new Map();
      const active: string[] = await this.nodeRegistryRead['getAllActiveNodes']();
      const usdcAddr = this.contractManager?.getContractAddress
        ? await this.contractManager.getContractAddress('usdcToken').catch(() => null as any)
        : null;
      const read = await mapWithConcurrency(active, DISCOVERY_CONCURRENCY, async (address) => {
        try {
          const info = await this.nodeRegistryRead['getNodeFullInfo'](address);
          if (!usdcAddr) return { address, info, prices: undefined };
          const [ids, prices]: [string[], bigint[]] = await this.nodeRegistryRead['getHostModelPrices'](address, usdcAddr);
          return { address, info, prices: new Map(ids.map((id, i) => [String(id).toLowerCase(), prices[i]])) };
        } catch (error) {
          console.warn(`[HostManager] Failed to get info for host ${address}, skipping:`, error);
          return null;
        }
      });
      const byModel = new Map<string, HostInfo[]>(modelIds.map((id) => [id.toLowerCase(), []]));
      for (const host of read) {
        if (!host) continue;
        const base = this.hostInfoFrom(host.address, host.info);   // parsed once per host
        const seen = new Set<string>();
        for (const listed of (host.info[5] ?? []) as string[]) {
          const key = String(listed).toLowerCase();
          const list = byModel.get(key);
          if (!list || seen.has(key)) continue;   // a model listed twice counts once
          seen.add(key);
          const info: HostInfo = { ...base, metadata: { ...base.metadata } };   // its own object: this model's price
          if (host.prices) {
            const price = host.prices.get(key);
            if (!price) continue;   // no model pricing: left out, as findHostsForModel does
            info.minPricePerTokenStable = price;
          }
          list.push(info);
        }
      }
      return new Map(modelIds.map((id) => {
        const hosts = byModel.get(id.toLowerCase())!;
        return [id, opts.inRegion ? this.admitted(this.regionPolicy.filterLoaded('discovery', hosts, this.regionTransform)) : hosts];
      }));
    } catch (error: any) {
      if (REGION_GATE_CODES.has(error?.code)) throw error;   // the list expired during the reads (1.39.37)
      throw new SDKError(`Failed to find hosts for models: ${error.message}`, 'DISCOVERY_ERROR', error);
    }
  }

  /** A host's HostInfo from its `getNodeFullInfo` tuple (metadata parsed with defaults on failure). A new object per
   *  call: the pricing step sets this model's price on it. */
  private hostInfoFrom(address: string, info: any): HostInfo {
    console.log(`[HostManager] Raw getNodeFullInfo(${address}):`, JSON.stringify(info, (_, v) => typeof v === 'bigint' ? v.toString() + 'n' : v));
    const defaults = (): HostMetadata => ({
      hardware: { gpu: 'Unknown', vram: 0, ram: 0 },
      capabilities: ['inference', 'streaming'],
      location: 'Unknown',
      maxConcurrent: 10,
      costPerToken: Number(info[7] || 0)
    });
    let metadata: HostMetadata;
    try {
      if (info[3] && typeof info[3] === 'string' && info[3].startsWith('{')) {
        const parsed = JSON.parse(info[3]);
        metadata = {
          hardware: parsed.hardware || { gpu: 'Unknown', vram: 0, ram: 0 },
          capabilities: parsed.capabilities || ['inference', 'streaming'],
          location: parsed.location || 'Unknown',
          maxConcurrent: parsed.maxConcurrent || 10,
          costPerToken: Number(info[7] || 0),
          publicKey: parsed.publicKey,
          x402: parsed.x402,
          ...('access' in parsed ? { access: parsed.access } : {}),   // the host's access rule, as read (1.39.51 P1)
        };
      } else {
        metadata = defaults();
      }
    } catch (e) {
      console.warn(`[HostManager] Failed to parse metadata for ${address}, using defaults`);
      metadata = defaults();
    }
    return {
      address,
      apiUrl: info[4],                           // apiUrl at index 4
      metadata,
      supportedModels: info[5],                  // model IDs array at index 5
      isActive: info[2],                         // isActive at index 2
      stake: info[1],                            // stake at index 1
      minPricePerTokenNative: info[6] || 0n,     // Native pricing at index 6
      minPricePerTokenStable: info[7] || 0n      // Stable pricing at index 7
    };
  }

  /**
   * Update host's supported models
   */
  async updateHostModels(newModels: ModelSpec[]): Promise<string> {
    if (!this.initialized || !this.signer || !this.nodeRegistry) {
      throw new SDKError('HostManager not initialized', 'HOST_NOT_INITIALIZED');
    }

    try {
      const hostAddress = await this.signer.getAddress();
      const modelIds: string[] = [];

      // Validate and collect model IDs
      for (const model of newModels) {
        const modelId = await this.modelManager.getModelId(model.repo, model.file);
        const isApproved = await this.modelManager.isModelApproved(modelId);

        if (!isApproved) {
          throw new ModelNotApprovedError(modelId, model.repo, model.file);
        }

        modelIds.push(modelId);
      }

      // Update models on-chain
      const tx = await this.nodeRegistry['updateNodeModels'](modelIds, {
        gasLimit: 300000n
      });

      const receipt = await tx.wait(3); // Wait for 3 confirmations
      if (!receipt || receipt.status !== 1) {
        throw new ModelRegistryError(
          'Model update transaction failed',
          this.nodeRegistry?.address
        );
      }

      return receipt.hash;
    } catch (error: any) {
      if (error instanceof ModelNotApprovedError ||
          error instanceof ModelRegistryError) {
        throw error;
      }
      throw new ModelRegistryError(
        `Failed to update host models: ${error.message}`,
        this.nodeRegistry?.address
      );
    }
  }

  /**
   * Get host's supported models
   */
  async getHostModels(hostAddress: string): Promise<string[]> {
    if (!this.initialized || !this.nodeRegistry) {
      throw new SDKError('HostManager not initialized', 'HOST_NOT_INITIALIZED');
    }

    try {
      const info = await this.nodeRegistryRead['getNodeFullInfo'](hostAddress);
      return info[5]; // Model IDs are at index 5
    } catch (error: any) {
      console.error('Error fetching host models:', error);
      return [];
    }
  }

  /**
   * Get host registration status with models
   */
  async getHostStatus(hostAddress: string): Promise<{
    isRegistered: boolean;
    isActive: boolean;
    supportedModels: string[];
    stake: bigint;
    metadata?: HostMetadata;
    apiUrl?: string;
    minPricePerTokenNative?: bigint;   // Native token pricing (ETH/BNB)
    minPricePerTokenStable?: bigint;   // Stablecoin pricing (USDC)
  }> {
    if (!this.initialized || !this.nodeRegistry) {
      throw new SDKError('HostManager not initialized', 'HOST_NOT_INITIALIZED');
    }

    try {
      const info = await this.nodeRegistryRead['getNodeFullInfo'](hostAddress);

      // Check if registered (operator address will be non-zero)
      const isRegistered = info[0] !== ethers.ZeroAddress;

      if (!isRegistered) {
        return {
          isRegistered: false,
          isActive: false,
          supportedModels: [],
          stake: 0n
        };
      }

      // Parse metadata if available
      let metadata: HostMetadata | undefined;
      try {
        if (info[3]) {
          metadata = JSON.parse(info[3]);
        }
      } catch (e) {
        console.warn('Failed to parse metadata:', e);
      }

      return {
        isRegistered: true,
        isActive: info[2],                          // isActive at index 2
        supportedModels: info[5],                   // model IDs at index 5
        stake: info[1],                             // stake at index 1
        metadata,
        apiUrl: info[4],                            // apiUrl at index 4
        minPricePerTokenNative: info[6] || 0n,      // Native pricing at index 6 (8-field struct)
        minPricePerTokenStable: info[7] || 0n       // Stable pricing at index 7 (8-field struct)
      };
    } catch (error: any) {
      console.error('Error fetching host status:', error);
      return {
        isRegistered: false,
        isActive: false,
        supportedModels: [],
        stake: 0n
      };
    }
  }

  /**
   * Get active hosts from blockchain
   */
  async getActiveHosts(): Promise<HostInfo[]> {
    try {
      if (!this.nodeRegistryAddress) {
        throw new SDKError('NodeRegistry address not configured', 'CONFIG_ERROR');
      }

      // Ensure discoveryService is initialized
      if (!this.discoveryService) {
        const provider = this.readProvider ?? this.signer?.provider;
        if (!provider) {
          throw new SDKError('No provider available', 'PROVIDER_ERROR');
        }
        this.discoveryService = new HostDiscoveryService(
          this.nodeRegistryAddress,
          provider
        );
      }

      // Get real hosts with full metadata from blockchain
      const activeNodes = await this.discoveryService.getAllActiveNodes();

      // Transform NodeInfo to HostInfo format
      return activeNodes.map(node => {
        // Parse metadata if it's a string
        let metadata: HostMetadata;
        if (typeof node.metadata === 'string' && node.metadata.startsWith('{')) {
          try {
            const parsed = JSON.parse(node.metadata);
            metadata = {
              hardware: parsed.hardware || { gpu: 'Unknown', vram: 0, ram: 0 },
              capabilities: parsed.capabilities || ['inference', 'streaming'],
              location: parsed.location || 'Unknown',
              maxConcurrent: parsed.maxConcurrent || 10,
              costPerToken: Number(node.minPricePerTokenStable || 0),
              publicKey: parsed.publicKey,
              x402: parsed.x402,
            };
          } catch {
            metadata = {
              hardware: { gpu: 'Unknown', vram: 0, ram: 0 },
              capabilities: ['inference', 'streaming'],
              location: 'Unknown',
              maxConcurrent: 10,
              costPerToken: Number(node.minPricePerTokenStable || 0)
            };
          }
        } else {
          metadata = {
            hardware: { gpu: 'Unknown', vram: 0, ram: 0 },
            capabilities: ['inference', 'streaming'],
            location: 'Unknown',
            maxConcurrent: 10,
            costPerToken: Number(node.minPricePerTokenStable || 0)
          };
        }

        return {
          address: node.nodeAddress,
          apiUrl: node.apiUrl,
          endpoint: node.apiUrl, // Alias for backward compatibility
          metadata,
          supportedModels: node.models || [],
          models: node.models || [], // Alias for backward compatibility
          isActive: node.isActive,
          isRegistered: true, // Backward compatibility
          stake: node.stakedAmount || 1000000000000000000n,
          stakedAmount: node.stakedAmount || 1000000000000000000n, // Alias for backward compatibility
          reputation: node.reputation || 95, // Backward compatibility
          // Use actual pricing from contract
          pricePerToken: Number(node.minPricePerTokenStable || 0), // Backward compatibility - stable price
          minPricePerTokenNative: node.minPricePerTokenNative || 0n,
          minPricePerTokenStable: node.minPricePerTokenStable || 0n
        } as HostInfo;
      });
    } catch (error: any) {
      console.error('Failed to get active hosts:', error);
      // Return empty array - let UI handle empty state properly
      return [];
    }
  }

  /**
   * Discover all active hosts (simplified version for compatibility)
   */
  async discoverAllActiveHosts(): Promise<Array<{nodeAddress: string; apiUrl: string}>> {
    if (!this.initialized || !this.discoveryService) {
      throw new SDKError('HostManager not initialized', 'HOST_NOT_INITIALIZED');
    }

    try {
      const nodes = await this.discoveryService.getAllActiveNodes();
      return nodes.map(n => ({
        nodeAddress: n.nodeAddress,
        apiUrl: n.apiUrl
      }));
    } catch (error: any) {
      throw new SDKError(
        `Failed to discover active hosts: ${error.message}`,
        'DISCOVERY_ERROR',
        { originalError: error }
      );
    }
  }

  /**
   * Discover all active hosts with model information
   */
  async discoverAllActiveHostsWithModels(): Promise<HostInfo[]> {
    if (!this.initialized || !this.nodeRegistry) {
      throw new SDKError('HostManager not initialized', 'HOST_NOT_INITIALIZED');
    }

    try {
      // Get all active nodes
      const activeNodes = await this.nodeRegistryRead['getAllActiveNodes']();
      const hosts: HostInfo[] = [];

      for (const address of activeNodes) {
        try {
          const info = await this.nodeRegistryRead['getNodeFullInfo'](address);

          // Parse metadata with defaults on failure
          let metadata: HostMetadata;
          try {
            if (info[3] && typeof info[3] === 'string' && info[3].startsWith('{')) {
              const parsed = JSON.parse(info[3]);
              metadata = {
                hardware: parsed.hardware || { gpu: 'Unknown', vram: 0, ram: 0 },
                capabilities: parsed.capabilities || ['inference', 'streaming'],
                location: parsed.location || 'Unknown',
                maxConcurrent: parsed.maxConcurrent || 10,
                costPerToken: Number(info[7] || 0),
                publicKey: parsed.publicKey,
                x402: parsed.x402,
              };
            } else {
              metadata = {
                hardware: { gpu: 'Unknown', vram: 0, ram: 0 },
                capabilities: ['inference', 'streaming'],
                location: 'Unknown',
                maxConcurrent: 10,
                costPerToken: Number(info[7] || 0)
              };
            }
          } catch (e) {
            console.warn(`[HostManager] Failed to parse metadata for ${address}, using defaults`);
            metadata = {
              hardware: { gpu: 'Unknown', vram: 0, ram: 0 },
              capabilities: ['inference', 'streaming'],
              location: 'Unknown',
              maxConcurrent: 10,
              costPerToken: Number(info[7] || 0)
            };
          }

          hosts.push({
            address,
            apiUrl: info[4],                           // apiUrl at index 4
            metadata,
            supportedModels: info[5],                  // model IDs at index 5
            isActive: info[2],                         // isActive at index 2
            stake: info[1],                            // stake at index 1
            minPricePerTokenNative: info[6] || 0n,     // Native pricing at index 6
            minPricePerTokenStable: info[7] || 0n      // Stable pricing at index 7
          });
        } catch (error) {
          console.warn(`[HostManager] Failed to get info for host ${address}, skipping:`, error);
          continue;
        }
      }

      return hosts;
    } catch (error: any) {
      throw new SDKError(`Failed to discover hosts: ${error.message}`, 'DISCOVERY_ERROR', error);
    }
  }

  /**
   * Discover hosts that support x402 payments from their on-chain metadata.
   * Optionally filter by modelId.
   */
  async getX402CapableHosts(modelId?: string): Promise<HostInfo[]> {
    if (!this.initialized || !this.nodeRegistry) {
      throw new SDKError('HostManager not initialized', 'HOST_NOT_INITIALIZED');
    }

    let hosts: HostInfo[];
    if (modelId) {
      hosts = await this.findHostsForModel(modelId);
    } else {
      hosts = await this.discoverAllActiveHostsWithModels();
    }

    return hosts.filter(h => h.metadata.x402 !== undefined);
  }

  /**
   * Check if host supports a specific model
   */
  async hostSupportsModel(hostAddress: string, modelId: string): Promise<boolean> {
    const models = await this.getHostModels(hostAddress);
    return models.includes(modelId);
  }

  /**
   * Get the underlying discovery service
   */
  getDiscoveryService(): HostDiscoveryService | undefined {
    return this.discoveryService;
  }

  /**
   * Get the model manager instance
   */
  getModelManager(): ModelManager {
    return this.modelManager;
  }

  /**
   * Update host's supported models
   */
  async updateSupportedModels(modelIds: string[]): Promise<string> {
    // Ensure initialized
    if (!this.initialized) {
      await this.initialize();
    }

    if (!this.signer || !this.nodeRegistry) {
      throw new ModelRegistryError('Not initialized', this.nodeRegistryAddress);
    }

    try {
      // Convert string model IDs to bytes32 format if needed
      const modelIdsBytes32 = modelIds.map(id => {
        // If it's already a hex string starting with 0x, use it
        if (id.startsWith('0x')) {
          return id;
        }
        // Otherwise, convert the number to bytes32
        return ethers.zeroPadValue(ethers.toBeHex(BigInt(id)), 32);
      });


      // Ensure the contract interface has the function
      if (!this.nodeRegistry.updateSupportedModels) {
        console.error('updateSupportedModels function not found on contract');
        throw new Error('Contract method updateSupportedModels not found');
      }

      // Call updateSupportedModels on the NodeRegistry contract
      const tx = await this.nodeRegistry.updateSupportedModels(
        modelIdsBytes32,
        { gasLimit: 500000n }
      );

      const receipt = await tx.wait(3); // Wait for 3 confirmations

      if (!receipt || receipt.status !== 1) {
        throw new ModelRegistryError(
          'Failed to update supported models',
          this.nodeRegistry.address
        );
      }

      return receipt.hash;
    } catch (error: any) {
      throw new ModelRegistryError(
        `Failed to update supported models: ${error.message}`,
        this.nodeRegistry?.address,
        error
      );
    }
  }

  /**
   * Get host information (IHostManager interface compatibility)
   */
  async getHostInfo(address: string): Promise<HostInfo> {
    const status = await this.getHostStatus(address);

    return {
      address,
      isRegistered: status.isRegistered,
      isActive: status.isActive,
      apiUrl: status.apiUrl || '',
      metadata: status.metadata || {
        hardware: { gpu: '', vram: 0, ram: 0 },
        capabilities: { streaming: false },
        location: '',
        maxConcurrent: 0,
        costPerToken: 0
      },
      supportedModels: status.supportedModels || [],
      stake: status.stake,
      minPricePerTokenNative: status.minPricePerTokenNative || 0n,  // Native pricing
      minPricePerTokenStable: status.minPricePerTokenStable || 0n   // Stable pricing
    };
  }

  /**
   * Get host public key for encryption (with signature-based recovery fallback)
   *
   * This method:
   * 1. Checks the cache first for performance
   * 2. Tries to get public key from host metadata (preferred)
   * 3. Falls back to signature-based recovery if metadata missing
   * 4. Caches the recovered key for future use
   *
   * @param hostAddress - Host's EVM address
   * @param hostApiUrl - Optional host API URL (overrides contract's apiUrl)
   * @returns Compressed public key as hex string (66 chars)
   * @throws Error if public key cannot be obtained
   */
  async getHostPublicKey(hostAddress: string, hostApiUrl?: string): Promise<string> {
    // Check cache first
    if (this.publicKeyCache.has(hostAddress)) {
      return this.publicKeyCache.get(hostAddress)!;
    }

    // Try to get from metadata
    const hostInfo = await this.getHostInfo(hostAddress);
    if (hostInfo.metadata.publicKey) {
      this.publicKeyCache.set(hostAddress, hostInfo.metadata.publicKey);
      return hostInfo.metadata.publicKey;
    }

    // Fall back to signature recovery
    const apiUrl = hostApiUrl || hostInfo.apiUrl;
    if (!apiUrl) {
      throw new SDKError(
        `Cannot recover public key for host ${hostAddress}: no API URL available`,
        'NO_API_URL'
      );
    }
    this.regionPolicy.assertHost({ address: hostAddress, endpoint: apiUrl, job: 'probe' }, this.regionTransform);   // the challenge is a host contact (1.39.27)

    // Request signature-based recovery
    const pubKey = await requestHostPublicKey(apiUrl, hostAddress);
    this.publicKeyCache.set(hostAddress, pubKey);
    return pubKey;
  }

  /**
   * Get web search capabilities for a host.
   *
   * Fetches the host's /v1/version endpoint to detect if web search
   * is supported and which provider is configured.
   *
   * @param hostAddress - Host's EVM address (used to lookup API URL from contract)
   * @param apiUrl - Optional API URL to use instead of looking up from contract
   * @returns WebSearchCapabilities object
   *
   * @example
   * ```typescript
   * const capabilities = await hostManager.getWebSearchCapabilities(hostAddress);
   * if (capabilities.supportsWebSearch) {
   *   console.log(`Host uses ${capabilities.provider} search`);
   * }
   * ```
   */
  async getWebSearchCapabilities(
    hostAddress: string,
    apiUrl?: string
  ): Promise<WebSearchCapabilities> {
    // In a storage region web search is refused (1.39.27): no host offers it there, and none is asked.
    if (this.regionPolicy.regional) {
      return { ...NO_WEB_SEARCH };
    }
    // Get API URL from parameter or lookup from contract
    let hostApiUrl = apiUrl;
    if (!hostApiUrl) {
      try {
        const hostInfo = await this.getHostInfo(hostAddress);
        hostApiUrl = hostInfo.apiUrl;
      } catch {
        // If we can't get host info, return no capabilities
        return {
          supportsWebSearch: false,
          supportsInferenceSearch: false,
          provider: null,
          rateLimitPerMinute: 0,
        };
      }
    }

    if (!hostApiUrl) {
      return {
        supportsWebSearch: false,
        supportsInferenceSearch: false,
        provider: null,
        rateLimitPerMinute: 0,
      };
    }

    return getWebSearchCapabilitiesFromHost(hostApiUrl);
  }

  /**
   * Whether the host accepts image input (1.39.36): `'supported'` / `'unsupported'` from node 8.67.2's
   * `capabilities.imageInput`, `'unknown'` for an older node or a failed read. One GET `<apiUrl>/v1/version` (3 s). Ask it
   * before funding a chat whose message carries images. In a storage region the host must be listed (else
   * REGION_HOST_NOT_ALLOWED, nothing contacted).
   */
  async getImageInputSupport(apiUrl: string, hostAddress?: string): Promise<ImageInputSupport> {
    this.regionPolicy.assertHost({ address: hostAddress, endpoint: apiUrl, job: 'probe' }, this.regionTransform);
    return (await readImageInputSupport(apiUrl)).support;
  }

  /**
   * Whether the host does tool calling itself (wire contract v1, node 8.71.0; 1.39.48): `'supported'` only when its
   * /v1/version says `capabilities.toolCalling` true. `'unknown'` (an older node, a failed read) must be treated as no:
   * such a node bills a messages payload as a prompt. One GET (3 s); in a storage region the host must be listed.
   */
  async getToolCallingSupport(apiUrl: string, hostAddress?: string): Promise<ToolCallingSupport> {
    this.regionPolicy.assertHost({ address: hostAddress, endpoint: apiUrl, job: 'probe' }, this.regionTransform);
    return (await readToolCallingSupport(apiUrl)).support;
  }

  /**
   * The host's history settings (1.39.44): `sessionContextReuse` (node 8.67.4) and `sessionHistoryCompaction` (node
   * 8.68.0, the host summarises a long chat's oldest messages), each `'on'` / `'off'`, or `'unknown'` for an older node or
   * a failed read. One GET `<apiUrl>/v1/version` (3 s). In a storage region the host must be listed (else
   * REGION_HOST_NOT_ALLOWED, nothing contacted).
   */
  async getHostHistorySettings(apiUrl: string, hostAddress?: string): Promise<HostHistorySettings> {
    this.regionPolicy.assertHost({ address: hostAddress, endpoint: apiUrl, job: 'probe' }, this.regionTransform);
    return readHostHistorySettings(apiUrl);
  }

  /** The storage region's host gate (1.39.27), installed by FabstirSDKCore for its region. */
  setRegionPolicy(policy: RegionPolicy): void {
    this.regionPolicy = policy;
  }

  /** Set by the SessionManager from its endpoint transform (1.39.27). */
  setRegionTransform(transform?: (url: string) => string): void {
    this.regionTransform = transform;
  }

  /**
   * Get image generation capabilities from a host.
   *
   * @param hostAddress - Host's EVM address
   * @param apiUrl - Optional API URL (skips contract lookup if provided)
   * @returns Image generation capabilities
   */
  async getImageGenerationCapabilities(
    hostAddress: string,
    apiUrl?: string
  ): Promise<ImageGenerationCapabilities> {
    let hostApiUrl = apiUrl;
    if (!hostApiUrl) {
      try {
        const hostInfo = await this.getHostInfo(hostAddress);
        hostApiUrl = hostInfo.apiUrl;
      } catch {
        return {
          supportsImageGeneration: false,
          supportsEncryptedWebSocket: false,
          supportsHttp: false,
          hasSafetyClassifier: false,
          hasOutputClassifier: false,
          hasBilling: false,
          hasContentHashes: false,
        };
      }
    }

    if (!hostApiUrl) {
      return {
        supportsImageGeneration: false,
        supportsEncryptedWebSocket: false,
        supportsHttp: false,
        hasSafetyClassifier: false,
        hasOutputClassifier: false,
        hasBilling: false,
        hasContentHashes: false,
      };
    }

    this.regionPolicy.assertHost({ address: hostAddress, endpoint: hostApiUrl, job: 'probe' }, this.regionTransform);   // 1.39.27
    return getImageGenerationCapabilitiesFromHost(hostApiUrl);
  }

  /**
   * Update the API URL for the host
   */
  async updateApiUrl(apiUrl: string): Promise<string> {
    // Ensure initialized
    if (!this.initialized) {
      await this.initialize();
    }

    if (!this.signer || !this.nodeRegistry) {
      throw new ModelRegistryError('Not initialized', this.nodeRegistryAddress);
    }

    try {

      // Call updateApiUrl on the NodeRegistry contract
      const tx = await this.nodeRegistry.updateApiUrl(
        apiUrl,
        { gasLimit: 300000n }
      );

      const receipt = await tx.wait(3); // Wait for 3 confirmations

      if (!receipt || receipt.status !== 1) {
        throw new ModelRegistryError(
          'Failed to update API URL',
          this.nodeRegistry.address
        );
      }

      return receipt.hash;
    } catch (error: any) {
      throw new ModelRegistryError(
        `Failed to update API URL: ${error.message}`,
        this.nodeRegistry?.address,
        error
      );
    }
  }

  /**
   * Get all model prices for a host for a specific token
   * Phase 18: Now requires token parameter. Returns (modelId, price) pairs.
   * @param hostAddress - Host's EVM address
   * @param tokenAddress - Token address (ethers.ZeroAddress for native, USDC for stable)
   * @returns Array of ModelPricing objects (price=0 entries filtered out)
   */
  async getHostModelPrices(hostAddress: string, tokenAddress: string): Promise<ModelPricing[]> {
    if (!this.initialized) {
      await this.initialize();
    }

    if (!this.nodeRegistry) {
      throw new SDKError('HostManager not initialized', 'HOST_NOT_INITIALIZED');
    }

    try {
      // Phase 18: contract returns (bytes32[], uint256[]) for a specific token
      const [modelIds, prices] = await this.nodeRegistryRead['getHostModelPrices'](hostAddress, tokenAddress);

      const result: ModelPricing[] = [];
      for (let i = 0; i < modelIds.length; i++) {
        const price = BigInt(prices[i] || 0n);

        // Filter out price=0 entries (means "not configured" per Phase 18 migration doc)
        if (price === 0n) continue;

        result.push({
          modelId: modelIds[i],
          price
        });
      }

      return result;
    } catch (error: any) {
      console.error('Error fetching host model prices:', error);
      return [];
    }
  }

  /**
   * Get effective pricing for a specific model
   * Returns the custom price if set, otherwise returns the host's default price
   * @param hostAddress - Host's EVM address
   * @param modelId - Model ID (bytes32 hash)
   * @param tokenAddress - Token address (ethers.ZeroAddress for native, USDC address for stable)
   * @returns Effective price as bigint (custom if set, otherwise default)
   */
  /** The model's on-chain rate cap in tokens per second (1.39.17). */
  async getModelRateLimit(modelId: string): Promise<number> {
    return this.modelManager.getModelRateLimit(modelId);
  }

  async getModelPricing(
    hostAddress: string,
    modelId: string,
    tokenAddress: string
  ): Promise<bigint> {
    if (!this.initialized) {
      await this.initialize();
    }

    if (!this.nodeRegistry) {
      throw new SDKError('HostManager not initialized', 'HOST_NOT_INITIALIZED');
    }

    // Validate modelId is a bytes32 hash (0x + 64 hex chars)
    if (!modelId.match(/^0x[a-fA-F0-9]{64}$/)) {
      throw new SDKError(
        `Invalid modelId format: ${modelId}. Expected bytes32 hash (0x + 64 hex chars). ` +
        `If you have a model string like "repo:file", convert it to a hash first.`,
        'INVALID_MODEL_ID'
      );
    }

    const price = await this.nodeRegistryRead.getModelPricing(hostAddress, modelId, tokenAddress);
    const priceValue = BigInt(price);

    if (priceValue === 0n) {
      throw new SDKError(
        `Model pricing returned 0 for model ${modelId}. This may indicate the model is not registered with this host.`,
        'ZERO_MODEL_PRICE'
      );
    }

    return priceValue;
  }

  /**
   * Get host accumulated earnings for a specific token
   * @param hostAddress - Host address to check earnings for
   * @param tokenAddress - Token address (use ethers.ZeroAddress for native ETH/BNB)
   * @returns Accumulated earnings as bigint (in token's smallest unit)
   */
  async getHostEarnings(hostAddress: string, tokenAddress: string): Promise<bigint> {
    if (!this.initialized) {
      throw new SDKError('HostManager not initialized', 'HOST_NOT_INITIALIZED');
    }

    if (!this.hostEarningsAddress) {
      throw new SDKError('Host earnings contract not configured', 'NO_EARNINGS_CONTRACT');
    }

    try {
      const hostEarningsABI = await this.contractManager.getContractABI('hostEarnings');
      const provider = this.readProvider ?? this.signer?.provider ?? await this.contractManager.getProvider();

      const earnings = new ethers.Contract(
        this.hostEarningsAddress,
        hostEarningsABI,
        provider
      );

      const balance = await earnings.getBalance(hostAddress, tokenAddress);
      return balance;
    } catch (error: any) {
      throw new SDKError(
        `Failed to get host earnings: ${error.message}`,
        'GET_EARNINGS_ERROR',
        { originalError: error }
      );
    }
  }

  /**
   * Withdraw earnings from HostEarnings contract
   */
  async withdrawEarnings(tokenAddress: string): Promise<string> {
    if (!this.initialized || !this.signer) {
      throw new SDKError('HostManager not initialized', 'HOST_NOT_INITIALIZED');
    }

    if (!this.hostEarningsAddress) {
      throw new SDKError('Host earnings contract not configured', 'NO_EARNINGS_CONTRACT');
    }

    try {
      const hostEarningsABI = await this.contractManager.getContractABI('hostEarnings');
      const earnings = new ethers.Contract(
        this.hostEarningsAddress,
        hostEarningsABI,
        this.signer
      );

      // Use withdrawAll to withdraw all accumulated earnings for the token
      const tx = await earnings.withdrawAll(tokenAddress);

      const receipt = await tx.wait(3); // Wait for 3 confirmations
      if (!receipt || receipt.status !== 1) {
        throw new SDKError('Withdrawal failed', 'WITHDRAWAL_FAILED');
      }

      return receipt.hash;
    } catch (error: any) {
      throw new SDKError(
        `Failed to withdraw earnings: ${error.message}`,
        'WITHDRAWAL_ERROR',
        { originalError: error }
      );
    }
  }

  /**
   * Unregister the host from the NodeRegistry contract
   * This will return any staked FAB tokens back to the host
   */
  async unregisterHost(): Promise<string> {
    if (!this.initialized || !this.signer || !this.nodeRegistry) {
      throw new SDKError('HostManager not initialized', 'HOST_NOT_INITIALIZED');
    }

    try {
      // Call the unregisterNode function on the NodeRegistry contract
      const tx = await this.nodeRegistry.unregisterNode();

      const receipt = await tx.wait(3); // Wait for 3 confirmations
      if (!receipt || receipt.status !== 1) {
        throw new SDKError('Unregistration failed', 'UNREGISTRATION_FAILED');
      }

      return receipt.hash;
    } catch (error: any) {
      throw new SDKError(
        `Failed to unregister host: ${error.message}`,
        'UNREGISTRATION_ERROR',
        { originalError: error }
      );
    }
  }

  /**
   * Update the metadata for the host
   */
  async updateMetadata(metadata: string): Promise<string> {
    // Ensure initialized
    if (!this.initialized) {
      await this.initialize();
    }

    if (!this.signer || !this.nodeRegistry) {
      throw new ModelRegistryError('Not initialized', this.nodeRegistryAddress);
    }

    try {

      // Call updateMetadata on the NodeRegistry contract
      const tx = await this.nodeRegistry.updateMetadata(
        metadata,
        { gasLimit: 300000n }
      );

      const receipt = await tx.wait(3); // Wait for 3 confirmations

      if (!receipt || receipt.status !== 1) {
        throw new ModelRegistryError(
          'Failed to update metadata',
          this.nodeRegistry.address
        );
      }

      return receipt.hash;
    } catch (error: any) {
      throw new ModelRegistryError(
        `Failed to update metadata: ${error.message}`,
        this.nodeRegistry?.address,
        error
      );
    }
  }

  /**
   * Add additional stake to the host registration
   */
  async addStake(amount: string | bigint): Promise<string> {
    // Ensure initialized
    if (!this.initialized) {
      await this.initialize();
    }

    if (!this.signer || !this.nodeRegistry) {
      throw new SDKError('HostManager not initialized', 'HOST_NOT_INITIALIZED');
    }

    try {
      // Convert amount to wei if it's a string (FAB amount)
      // If it's already a bigint, assume it's already in wei
      let stakeAmountWei: bigint;
      if (typeof amount === 'string') {
        // Convert FAB to wei (18 decimals)
        stakeAmountWei = ethers.parseEther(amount);
      } else {
        stakeAmountWei = amount;
      }

      // Call stake on the NodeRegistry contract
      const tx = await this.nodeRegistry.stake(
        stakeAmountWei,
        { gasLimit: 200000n }
      );

      const receipt = await tx.wait(3); // Wait for 3 confirmations

      if (!receipt || receipt.status !== 1) {
        throw new SDKError('Failed to add stake', 'STAKE_FAILED');
      }

      return receipt.hash;
    } catch (error: any) {
      throw new SDKError(
        `Failed to add stake: ${error.message}`,
        'STAKE_ERROR',
        { originalError: error }
      );
    }
  }

  /**
   * Remove stake from host
   */
  async removeStake(amount: string): Promise<string> {
    if (!this.initialized) {
      await this.initialize();
    }

    if (!this.signer || !this.nodeRegistry) {
      throw new SDKError('HostManager not initialized', 'HOST_NOT_INITIALIZED');
    }

    try {
      const stakeAmount = ethers.parseUnits(amount, 18);

      // Remove stake
      const tx = await this.nodeRegistry.removeStake(stakeAmount, { gasLimit: 200000n });

      const receipt = await tx.wait(3); // Wait for 3 confirmations
      if (!receipt || receipt.status !== 1) {
        throw new SDKError('Remove stake failed', 'REMOVE_STAKE_FAILED');
      }

      return receipt.hash;
    } catch (error: any) {
      throw new SDKError(
        `Failed to remove stake: ${error.message}`,
        'REMOVE_STAKE_ERROR',
        { originalError: error }
      );
    }
  }

  /**
   * Withdraw stake (alias for removeStake, used by host-cli)
   */
  async withdrawStake(amount: string): Promise<string> {
    return this.removeStake(amount);
  }

  /**
   * Set host status (active/inactive)
   */
  async setHostStatus(active: boolean): Promise<string> {
    if (!this.initialized) {
      await this.initialize();
    }

    if (!this.signer || !this.nodeRegistry) {
      throw new SDKError('HostManager not initialized', 'HOST_NOT_INITIALIZED');
    }

    try {
      const tx = await this.nodeRegistry.setNodeStatus(active, { gasLimit: 150000n });

      const receipt = await tx.wait(3); // Wait for 3 confirmations
      if (!receipt || receipt.status !== 1) {
        throw new SDKError('Status update failed', 'STATUS_UPDATE_FAILED');
      }

      return receipt.hash;
    } catch (error: any) {
      throw new SDKError(
        `Failed to set host status: ${error.message}`,
        'STATUS_UPDATE_ERROR',
        { originalError: error }
      );
    }
  }

  /**
   * Get host reputation score
   */
  async getReputation(address: string): Promise<number> {
    if (!this.initialized) {
      await this.initialize();
    }

    // Reputation would come from a separate reputation contract
    // or off-chain reputation service
    return 100; // Default reputation
  }

  /**
   * Query hosts by model
   */
  async findHostsByModel(model: string): Promise<HostInfo[]> {
    if (!this.initialized) {
      await this.initialize();
    }

    // This would require indexing or event log scanning
    // For browser compatibility, would need a separate indexing service
    return [];
  }

  // ============= Model Validation Helpers (Feb 2026) =============

  /**
   * Check if host supports a specific model before creating session
   *
   * Provides better UX by failing fast instead of waiting for unclaimed job.
   *
   * @param hostAddress - Host address to check
   * @param modelId - bytes32 model identifier
   * @returns true if host supports the model, false otherwise
   */
  async validateHostSupportsModel(hostAddress: string, modelId: string): Promise<boolean> {
    if (!this.nodeRegistry) {
      throw new ModelRegistryError('NodeRegistry not initialized', '');
    }
    return this.nodeRegistryRead.nodeSupportsModel(hostAddress, modelId);
  }

  /**
   * Get all models supported by a host
   *
   * @param hostAddress - Host address to query
   * @returns Array of model IDs (bytes32) supported by the host
   */
  async getHostSupportedModels(hostAddress: string): Promise<string[]> {
    if (!this.nodeRegistry) {
      throw new ModelRegistryError('NodeRegistry not initialized', '');
    }
    return this.nodeRegistryRead.getNodeModels(hostAddress);
  }

  /**
   * Parse host models from metadata
   */
  private parseHostModels(metadata: string): string[] {
    if (!metadata) return [];

    // Parse comma-separated models from metadata
    const parts = metadata.split(',').map(s => s.trim());

    // Filter out non-model entries
    const models = parts.filter(part =>
      part.includes('llama') ||
      part.includes('gpt') ||
      part.includes('mistral') ||
      part.includes('claude') ||
      part.includes('gemma') ||
      part.includes('model')
    );

    return models;
  }

  /**
   * Parse host endpoint from metadata
   */
  private parseHostEndpoint(metadata: string): string | undefined {
    if (!metadata) return undefined;

    // Check if metadata contains URL format
    if (metadata.includes('http://') || metadata.includes('https://') ||
        metadata.includes('ws://') || metadata.includes('wss://')) {
      // Extract URL from metadata
      const urlMatch = metadata.match(/(https?|wss?):\/\/[^\s,]+/);
      return urlMatch ? urlMatch[0] : undefined;
    }

    return undefined;
  }
}