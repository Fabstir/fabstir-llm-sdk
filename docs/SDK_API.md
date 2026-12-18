# Fabstir SDK API Reference

## Table of Contents
- [Overview](#overview)
- [Installation](#installation)
- [Core SDK](#core-sdk)
- [Authentication](#authentication)
- [Session Management](#session-management)
- [Web Search Integration](#web-search-integration)
- [Image Generation](#image-generation)
  - [OpenAI-Compatible Bridge](#openai-compatible-bridge)
- [Video Transcoding](#video-transcoding)
- [Video Generation (LTX)](#video-generation-ltx)
- [Payment Management](#payment-management)
- [Model Governance](#model-governance)
- [Host Management](#host-management)
- [Storage Region (sdk-core 1.39.27)](#storage-region-sdk-core-13927)
- [Confidential Storage (sdk-core 1.39.0)](#confidential-storage-sdk-core-1390)
- [Storage Management](#storage-management)
  - [User Settings Storage](#user-settings-storage)
- [RAG and Vector Databases](#rag-and-vector-databases)
  - [VectorRAGManager](#vectorragmanager)
  - [DocumentManager](#documentmanager)
  - [Embedding Services](#embedding-services)
  - [Permissions and Sharing](#permissions-and-sharing)
- [Treasury Management](#treasury-management)
- [Client Manager](#client-manager)
- [WebSocket Communication](#websocket-communication)
- [Contract Integration](#contract-integration)
  - [Delegate-Pays Authorization](#delegate-pays-authorization-sdk-level-sdk-core-1210)
- [Services](#services)
- [Error Handling](#error-handling)
- [Types and Interfaces](#types-and-interfaces)
- [Usage Examples](#usage-examples)
- [Multi-Agent Orchestration](#multi-agent-orchestration-fabstirorchestrator)

## Overview

The Fabstir SDK provides a comprehensive interface for interacting with the Fabstir P2P LLM marketplace. The SDK has been refactored into browser-compatible (`@fabstir/sdk-core`) and Node.js-specific (`@fabstir/sdk-node`) packages.

### Key Features
- Browser-compatible core functionality
- USDC and ETH payment support
- Session-based LLM interactions with context preservation
- **RAG (Retrieval-Augmented Generation)** with vector databases, document upload, and semantic search
- **Image Generation** via FLUX.2 diffusion models (encrypted WebSocket + HTTP paths)
- **Video Transcoding** with GPU acceleration, encrypted source/output support, and real-time progress
- Model governance and validation
- WebSocket real-time streaming
- S5 decentralized storage integration
- Base Account Kit for gasless transactions
- Multi-chain support (Base Sepolia, opBNB testnet)
- Chain-aware wallet providers (EOA and Smart Accounts)
- Multi-agent orchestration with LLM-driven task decomposition
- x402 HTTP payment protocol for agent-to-agent USDC micropayments
- A2A protocol for agent discovery and delegation

## Multi-Chain Support

The SDK now provides comprehensive multi-chain support, allowing seamless operation across different blockchain networks.

### Supported Chains

| Chain | Chain ID | Native Token | Status | Min Deposit |
|-------|----------|--------------|--------|-------------|
| Base Sepolia | 84532 | ETH | Production | 0.0002 ETH |
| opBNB Testnet | 5611 | BNB | Development | 0.001 BNB |

### Chain Configuration

Each chain has its own configuration including contract addresses, RPC endpoints, and network-specific parameters:

```typescript
interface ChainConfig {
  chainId: number;
  name: string;
  nativeToken: 'ETH' | 'BNB';
  rpcUrl: string;
  contracts: {
    jobMarketplace: string;
    nodeRegistry: string;
    proofSystem: string;
    hostEarnings: string;
    modelRegistry: string;
    usdcToken: string;
    fabToken?: string;
  };
  minDeposit: string;
  blockExplorer: string;
}
```

### Default Chain Behavior

- The SDK defaults to Base Sepolia (chainId: 84532) when no chain is specified
- All operations are chain-aware and validate the target chain
- Smart contract addresses are automatically selected based on the active chain

## Installation

### Browser/React Applications

```bash
npm install @fabstir/sdk-core
```

### Node.js Applications

```bash
npm install @fabstir/sdk-core @fabstir/sdk-node
```

### Development Setup (npm link)

```bash
# In sdk-core directory
cd packages/sdk-core
pnpm build
npm link

# In your application
npm link @fabstir/sdk-core
```

## Core SDK

### Imports

The SDK exports the main class and utility functions:

```typescript
// Main SDK class
import { FabstirSDKCore } from '@fabstir/sdk-core';

// Wallet utilities for Base Account Kit integration
import {
  ensureSubAccount,
  createSubAccountSigner
} from '@fabstir/sdk-core';

// Types
import type {
  SubAccountOptions,
  SubAccountResult,
  SubAccountSignerOptions
} from '@fabstir/sdk-core';
```

### FabstirSDKCore

The main SDK class for browser environments.

```typescript
import { FabstirSDKCore } from '@fabstir/sdk-core';
```

#### Constructor

```typescript
new FabstirSDKCore(config?: FabstirSDKCoreConfig)
```

**Configuration:**
```typescript
interface FabstirSDKCoreConfig {
  rpcUrl: string;                     // REQUIRED: Blockchain RPC URL — serves EVERY contract read (1.38.1+); only writes go through the signer
  chainId?: number;                   // Optional: Chain ID (default: 84532 - Base Sepolia)
  contractAddresses: {                // REQUIRED: All 7 contracts
    jobMarketplace: string;           // REQUIRED
    nodeRegistry: string;             // REQUIRED
    proofSystem: string;              // REQUIRED
    hostEarnings: string;             // REQUIRED
    usdcToken: string;                // REQUIRED
    fabToken: string;                 // REQUIRED (was optional, now required)
    modelRegistry: string;            // REQUIRED (was optional, now required)
  };
  s5Config?: {                        // Optional: S5 storage config
    portalUrl?: string;
    seedPhrase?: string;              // Will be auto-generated if not provided
  };
}
```

**⚠️ IMPORTANT:** The SDK will throw clear errors if any required contract addresses are missing.

**Read/write provider split (1.38.1+):** every contract *read* (host discovery, model
enumeration, pricing, balances used by discovery) goes through a dedicated provider built from
`rpcUrl`; only transactions ride the wallet signer. This keeps read volume off the injected
wallet (MetaMask rate-limits dapps under discovery load) and keeps a deployment's reads on the
endpoint it configured. Two observability points:

```typescript
sdk.getReadProvider();        // the provider serving contract reads
sdk.getReadProviderSource();  // 'rpcUrl' | 'wallet' — 'wallet' is never silent (it warns)
```

**RPC endpoint and shared providers (1.39.1+):** use a public endpoint that needs no key —
`https://base-sepolia.gateway.tenderly.co` (full history, 50,000-block log ranges); alternatives
`https://base-sepolia-rpc.publicnode.com` (no history before block 46,000,000) and `https://sepolia.base.org`
(log queries limited to 1,000 blocks). Never commit an RPC URL that carries a key: read it from the environment.
The SDK builds **one provider per `(chainId, rpcUrl)` for the whole process**, with its network fixed, so an RPC
outage cannot turn into ethers' once-a-second network-detection retries, and every SDK instance and sign-in shares
it. Because a fixed network is never re-detected, the SDK asks the RPC for its chain once, at sign-in:
`NETWORK_UNREACHABLE` (retryable) when it does not answer within 30 s, `RPC_CHAIN_MISMATCH` (not retryable) when
`rpcUrl` serves another chain than `chainId`. `createReadOnlyProvider(rpcUrl, chainId)` now takes the chain id and
returns the shared provider. `PaymentManager.getPaymentHistory()` is removed (it cost ~4,000 `eth_getLogs` per call).

Because reads and writes now use different providers they could sit on different chains, so the
SDK asserts parity between the read chain and the signer's chain at manager initialization, on
the wallet's `chainChanged` event, and across `switchChain()` (which also rebuilds the read
provider for the new chain). A divergence throws `READ_WRITE_CHAIN_MISMATCH` naming both chain
ids rather than silently preferring one side.

**Example (REQUIRED Configuration):**
```typescript
const sdk = new FabstirSDKCore({
  rpcUrl: process.env.NEXT_PUBLIC_RPC_URL_BASE_SEPOLIA!,
  contractAddresses: {
    // ALL 7 REQUIRED - SDK will throw error if any missing
    jobMarketplace: process.env.NEXT_PUBLIC_CONTRACT_JOB_MARKETPLACE!,
    nodeRegistry: process.env.NEXT_PUBLIC_CONTRACT_NODE_REGISTRY!,
    proofSystem: process.env.NEXT_PUBLIC_CONTRACT_PROOF_SYSTEM!,
    hostEarnings: process.env.NEXT_PUBLIC_CONTRACT_HOST_EARNINGS!,
    usdcToken: process.env.NEXT_PUBLIC_CONTRACT_USDC_TOKEN!,
    fabToken: process.env.NEXT_PUBLIC_CONTRACT_FAB_TOKEN!,
    modelRegistry: process.env.NEXT_PUBLIC_CONTRACT_MODEL_REGISTRY!
  }
});
```

**Multi-Chain Configuration Examples:**

```typescript
import { ChainRegistry, ChainId } from '@fabstir/sdk-core/config';

// Base Sepolia Configuration (Default)
// Contract addresses from ChainRegistry (populated from .env.test)
const chain = ChainRegistry.getChain(ChainId.BASE_SEPOLIA);
const baseSepolia = new FabstirSDKCore({
  rpcUrl: process.env.RPC_URL_BASE_SEPOLIA!,
  chainId: ChainId.BASE_SEPOLIA, // 84532
  contractAddresses: {
    jobMarketplace: chain.contracts.jobMarketplace,
    nodeRegistry: chain.contracts.nodeRegistry,
    proofSystem: chain.contracts.proofSystem,
    hostEarnings: chain.contracts.hostEarnings,
    usdcToken: chain.contracts.usdcToken,
    fabToken: chain.contracts.fabToken,
    modelRegistry: chain.contracts.modelRegistry
  }
});

// opBNB Testnet Configuration (post-MVP)
const opBNBChain = ChainRegistry.getChain(ChainId.OPBNB_TESTNET);
const opBNBTestnet = new FabstirSDKCore({
  rpcUrl: 'https://opbnb-testnet-rpc.bnbchain.org',
  chainId: ChainId.OPBNB_TESTNET, // 5611
  contractAddresses: {
    // Addresses will be in ChainRegistry when opBNB contracts are deployed
    ...opBNBChain.contracts
  }
});
```

**Contract Addresses:**
```bash
# Source of truth: .env.test - never hardcode addresses
cat .env.test | grep CONTRACT_
```

## Authentication

### authenticate

Authenticates the SDK with various providers.

```typescript
async authenticate(
  method?: 'metamask' | 'privatekey' | 'signer' | 'aa-signer',
  options?: any,
): Promise<void>
```

**Parameters:**
- `method`: Authentication method — `'metamask'` (default), `'privatekey'`, `'signer'`, or `'aa-signer'` (added in 1.19.0).
- `options`: Mode-specific options.
  - For `'privatekey'`: `{ privateKey: string }`
  - For `'signer'`: `{ signer: ethers.Signer }`
  - For `'aa-signer'`: `{ smartAccountAddress, eoaPrivateKey, sendUserOp, rpcUrl, chainId }` — see Method 3 below.

**Example 1: Private Key Authentication:**
```typescript
await sdk.authenticate('privatekey', { privateKey: '0x...' });
```

**Example 2: Custom Signer Authentication (Base Account Kit):**
```typescript
import { ensureSubAccount, createSubAccountSigner } from '@fabstir/sdk-core';
import { createBaseAccountSDK } from "@base-org/account";

// 1. Setup Base Account Kit
const baseAccountSDK = createBaseAccountSDK({
  appName: "Your App Name",
  appChainIds: [84532], // Base Sepolia
  subAccounts: {
    unstable_enableAutoSpendPermissions: true
  }
});

// 2. Login with passkey (one-time popup)
const result = await baseAccountSDK.loginWithPasskey();
const smartWallet = result.address;
const baseProvider = result.provider;

// 3. Get or create sub-account with spend permissions
const subAccountResult = await ensureSubAccount(
  baseProvider,
  smartWallet as `0x${string}`,
  {
    tokenAddress: process.env.NEXT_PUBLIC_CONTRACT_USDC_TOKEN!,
    tokenDecimals: 6,
    maxAllowance: "1000000",  // $1M max
    periodDays: 365           // Valid for 1 year
  }
);

const subAccount = subAccountResult.address;

// 4. Create custom signer for popup-free transactions
const baseSigner = createSubAccountSigner({
  provider: baseProvider,
  subAccount: subAccount,
  primaryAccount: smartWallet,
  chainId: 84532
});

// 5. Authenticate SDK with custom signer
await sdk.authenticate("signer", {
  signer: baseSigner,
});
```

**Example 3: ERC-4337 Smart Account Authentication (`'aa-signer'` mode, since 1.19.0):**

For users whose Smart Account holds funds but whose EOA holds no ETH (email-only sign-in via Biconomy MEE, ZeroDev, Pimlico, etc.). All on-chain transactions route through a caller-supplied `sendUserOp` callback (bundler-agnostic); the EOA private key is used internally for off-chain signing only (`signMessage`, `signTypedData`, encrypted session init).

```typescript
import { FabstirSDKCore, type SendUserOpFn } from '@fabstir/sdk-core';

const sendUserOp: SendUserOpFn = async ({ to, data, value }) => {
  // Build + submit UserOp via your AA stack (Biconomy / ZeroDev / Pimlico / etc.)
  const { transactionHash } = await myBundler.sendUserOp({ to, data, value: value ?? 0n });
  return { transactionHash };  // sdk-core fetches the receipt itself
};

const sdk = new FabstirSDKCore({ /* ...config */ });
await sdk.authenticate('aa-signer', {
  smartAccountAddress: '0xSA...',  // 0x… — used as msg.sender for all chain tx
  eoaPrivateKey:        '0xEOA...', // 0x… — used ONLY for off-chain signing
  sendUserOp,
  rpcUrl:               'https://...',
  chainId:              84532,
});
```

**`SendUserOpFn` types** (importable from `@fabstir/sdk-core`):

```typescript
type SendUserOpCall   = { to: string; data: string; value?: bigint };  // value defaults to 0n
type SendUserOpResult = { transactionHash: string; [k: string]: unknown };  // extra fields permitted
type SendUserOpFn     = (call: SendUserOpCall) => Promise<SendUserOpResult>;
```

**Behavioral notes specific to `'aa-signer'` mode:**

- **Asymmetric address surface**: `sdk.getAddress()` returns the Smart Account address (the chain-side identity, used as `msg.sender` for every contract call). `sdk.getSigner()` returns the internal EOA `ethers.Wallet` for off-chain signing — `sdk.getSigner().getAddress()` returns the EOA address. **Do NOT** call `sendTransaction` on `sdk.getSigner()` — the EOA holds no ETH and the call will revert.
- **`tx.from` semantics**: when methods like `pm.depositNative` / `pm.sendEth` resolve, the returned `TransactionResponse.from` is the Smart Account address (matching `msg.sender` of the inner contract call), NOT the bundler relayer EOA that broadcast the on-chain tx. Use `tx.hash` for tx identity, not `tx.from`.
- **`switchChain()` not supported in 1.19.0**: throws `SDKError` with code `AA_SWITCH_CHAIN_UNSUPPORTED`. Workaround: `disconnect()` then re-`authenticate('aa-signer', { ...newChainOptions })`. Native AA-mode chain-switching is planned for v1.20.0.
- **Cross-RPC race tolerance**: when the caller's bundler RPC differs from sdk-core's `rpcUrl`, the SDK retries `getTransactionReceipt` up to 5× with 500ms backoff before throwing `AA_RECEIPT_NOT_VISIBLE`.

**SDKError codes from `authenticate('aa-signer', ...)`** (wrapped at the public-API layer as `AUTH_FAILED` with the inner code in the error message):
- `AA_SMART_ACCOUNT_MISSING`, `AA_EOA_KEY_MISSING`, `AA_SEND_USEROP_MISSING`, `AA_RPC_URL_MISSING`
- `AA_RECEIPT_NOT_VISIBLE` (cross-RPC race — bundler mined the tx but sdk-core's RPC hadn't seen it after 5 attempts)
- `AA_SIGN_TRANSACTION_UNSUPPORTED` (raised if anything tries to call `signTransaction` on the AA signer — use `sendTransaction` which routes through `sendUserOp`)

See `docs/fabstir-v2-reference/IMPLEMENTATION-AA-TRANSCODE-PAYMENT.md` Section A for the full design rationale.

### Base Account Kit Integration

#### Primary/Sub-Account Model
- **Primary Account**: Smart wallet with passkey authentication, holds main USDC balance
- **Sub-Account**: Session-specific account with spend permissions for popup-free transactions
- **Spend Permissions**: Configured allowances let sub-account pull funds from primary automatically
- **wallet_sendCalls**: EIP-5792 batch transactions enable atomic operations without popups

#### Architecture Benefits
- ✅ **One Popup Only**: Passkey authentication is the only popup required
- ✅ **Popup-Free Transactions**: All approvals, deposits, and session operations work without popups
- ✅ **Automatic Allowances**: Spend permissions auto-configured during sub-account creation
- ✅ **Reusable Sub-Accounts**: Same sub-account works across multiple sessions
- ✅ **SDK Utilities**: `ensureSubAccount()` and `createSubAccountSigner()` handle complexity
- ✅ **Gasless Experience**: No ETH needed for gas fees (Base Account Kit handles gas)

#### How It Works
1. **Initial Setup**: User authenticates once with passkey (creates/accesses smart wallet)
2. **Sub-Account Creation**: SDK creates sub-account with configured spend permissions
3. **Spend Permissions**: Sub-account can pull up to configured amount from primary account
4. **Popup-Free Operations**: All subsequent transactions use `wallet_sendCalls` (no popups)
5. **Atomic Batching**: Multiple operations bundled into single atomic transaction
6. **Session Reuse**: Same sub-account used for future sessions (no re-setup needed)

## Base Account Kit Wallet Utilities

The SDK provides comprehensive utilities for integrating Base Account Kit with popup-free transactions. These utilities simplify sub-account management and custom signer creation.

### ensureSubAccount

Creates or retrieves a sub-account with spend permissions configured.

```typescript
import { ensureSubAccount } from '@fabstir/sdk-core';

async ensureSubAccount(
  provider: any,
  primaryAccount: `0x${string}`,
  options: SubAccountOptions
): Promise<SubAccountResult>
```

**Parameters:**
```typescript
interface SubAccountOptions {
  tokenAddress: string;      // USDC or other ERC20 token
  tokenDecimals: number;      // Token decimals (6 for USDC)
  maxAllowance: string;       // Max allowance amount (e.g., "1000000" for $1M)
  periodDays: number;         // Permission period in days (e.g., 365)
}

interface SubAccountResult {
  address: string;            // Sub-account address
  isExisting: boolean;        // Whether sub-account already existed
}
```

**Example:**
```typescript
import { createBaseAccountSDK } from "@base-org/account";
import { ensureSubAccount } from "@fabstir/sdk-core";

// 1. Setup Base Account Kit
const baseAccountSDK = createBaseAccountSDK({
  appName: "Fabstir LLM",
  appChainIds: [84532],
  subAccounts: {
    unstable_enableAutoSpendPermissions: true
  }
});

const provider = await baseAccountSDK.getProvider();
const accounts = await provider.request({
  method: "eth_requestAccounts",
  params: []
});

const smartWallet = accounts[0]; // Primary account
const contracts = {
  USDC: process.env.CONTRACT_USDC_TOKEN! // From .env.test
};

// 2. Ensure sub-account exists with spend permissions
const subAccountResult = await ensureSubAccount(provider, smartWallet, {
  tokenAddress: contracts.USDC,
  tokenDecimals: 6,
  maxAllowance: "1000000",  // $1M USDC max
  periodDays: 365           // 1 year permission
});

console.log('Sub-account:', subAccountResult.address);
console.log('Already existed:', subAccountResult.isExisting);
```

**How It Works:**
1. Checks for existing sub-accounts for the domain/origin
2. If exists, returns existing sub-account address
3. If not, creates new sub-account via `wallet_addSubAccount`
4. Configures spend permission with specified token, allowance, and period
5. Returns sub-account address and whether it was newly created

### createSubAccountSigner

Creates a custom ethers-compatible signer that uses `wallet_sendCalls` for popup-free transactions.

```typescript
import { createSubAccountSigner } from '@fabstir/sdk-core';

function createSubAccountSigner(
  options: SubAccountSignerOptions
): Signer
```

**Parameters:**
```typescript
interface SubAccountSignerOptions {
  provider: any;              // Base Account Kit provider
  subAccount: string;         // Sub-account address (from address)
  primaryAccount: string;     // Primary smart wallet (for signatures)
  chainId: number;           // Chain ID for wallet_sendCalls
}
```

**Returns:** Custom signer compatible with ethers.js that:
- Uses `wallet_sendCalls` (EIP-5792) instead of `eth_sendTransaction`
- Polls `wallet_getCallsStatus` for transaction confirmation
- Returns proper `TransactionResponse` objects
- Avoids popup prompts after initial spend permission

**Example:**
```typescript
import { createSubAccountSigner } from "@fabstir/sdk-core";
import { FabstirSDKCore } from "@fabstir/sdk-core";

// Create custom signer
const baseSigner = createSubAccountSigner({
  provider: baseProvider,
  subAccount: subAccountAddress,
  primaryAccount: smartWallet,
  chainId: 84532  // Base Sepolia
});

// Authenticate SDK with custom signer
const sdk = new FabstirSDKCore({ /* config */ });
await sdk.authenticate("signer", {
  signer: baseSigner,
});

// Now all SDK operations use popup-free transactions!
const sessionManager = sdk.getSessionManager();
const { sessionId } = await sessionManager.startSession(/* ... */);
// ✅ No MetaMask popup!
```

**Key Features:**
- **Popup-Free**: Transactions execute without approval prompts
- **Atomic Batching**: Uses EIP-5792 `wallet_sendCalls` with atomic capability
- **Confirmation Polling**: Automatically waits for transaction confirmation
- **Ethers Compatible**: Works seamlessly with all ethers-based code
- **S5 Seed Integration**: Detects cached seeds to avoid signature popups

**Internal Implementation:**
```typescript
// The signer intercepts sendTransaction calls
async sendTransaction(tx: TransactionRequest): Promise<TransactionResponse> {
  // Convert to wallet_sendCalls format
  const calls = [{
    to: tx.to,
    data: tx.data,
    value: tx.value ? `0x${BigInt(tx.value).toString(16)}` : undefined,
  }];

  // Use wallet_sendCalls with sub-account
  const bundleId = await provider.request({
    method: 'wallet_sendCalls',
    params: [{
      version: '2.0.0',
      chainId: CHAIN_HEX,
      from: subAccount,
      calls: calls,
      capabilities: {
        atomic: { required: true },
      },
    }],
  });

  // Poll for confirmation
  const realTxHash = await pollForConfirmation(bundleId);

  // Return proper TransactionResponse
  return await ethersProvider.getTransaction(realTxHash);
}
```

### Complete Popup-Free Flow Example

```typescript
import { FabstirSDKCore, ensureSubAccount, createSubAccountSigner } from "@fabstir/sdk-core";
import { createBaseAccountSDK } from "@base-org/account";

async function setupPopupFreeTransactions() {
  // 1. Initialize SDK
  const sdk = new FabstirSDKCore({
    rpcUrl: process.env.NEXT_PUBLIC_RPC_URL_BASE_SEPOLIA!,
    contractAddresses: { /* all contract addresses */ }
  });

  // 2. Setup Base Account Kit
  const baseAccountSDK = createBaseAccountSDK({
    appName: "Your App",
    appChainIds: [84532],
    subAccounts: {
      unstable_enableAutoSpendPermissions: true  // Enable auto-spend
    }
  });

  const baseProvider = await baseAccountSDK.getProvider();
  const result = await baseProvider.request({
    method: "eth_requestAccounts",
    params: []
  });

  const smartWallet = result[0]; // Primary account with funds

  // 3. Ensure sub-account with spend permissions (SDK utility)
  const contracts = {
    USDC: process.env.CONTRACT_USDC_TOKEN! // From .env.test
  };

  const subAccountResult = await ensureSubAccount(baseProvider, smartWallet, {
    tokenAddress: contracts.USDC,
    tokenDecimals: 6,
    maxAllowance: "1000000",  // $1M max allowance
    periodDays: 365           // 1 year
  });

  const subAccount = subAccountResult.address;
  console.log('Sub-account ready:', subAccount);

  // 4. Create custom signer (SDK utility)
  const baseSigner = createSubAccountSigner({
    provider: baseProvider,
    subAccount: subAccount,
    primaryAccount: smartWallet,
    chainId: 84532
  });

  // 5. Authenticate SDK with custom signer
  await sdk.authenticate("signer", {
    signer: baseSigner,
  });

  console.log('SDK authenticated with popup-free signer');

  // 6. All operations now work without popups!
  const sessionManager = sdk.getSessionManager();
  const paymentManager = sdk.getPaymentManager();

  // Check allowance (no popup)
  const allowance = await paymentManager.checkAllowance(
    subAccount,
    contracts.JOB_MARKETPLACE,
    contracts.USDC
  );

  // Approve if needed (popup-free!)
  if (allowance < BigInt(1000000)) {
    await paymentManager.approveToken(
      contracts.JOB_MARKETPLACE,
      BigInt(1000000),
      contracts.USDC
    );
    console.log('✅ Approval complete (no popup!)');
  }

  // Start session (popup-free!)
  const { sessionId } = await sessionManager.startSession(
    modelHash,
    hostAddress,
    {
      depositAmount: "1.0",
      pricePerToken: 200,
      duration: 3600,
      proofInterval: 100,
      proofTimeoutWindow: 300 // 5 min proof timeout
    }
  );

  console.log('✅ Session started (no popup!)');

  // Send prompts (popup-free!)
  const response = await sessionManager.sendPrompt(
    sessionId,
    "Tell me a story"
  );

  console.log('Response:', response);

  // Everything works without popups after initial setup! 🎉
}
```

**Benefits of This Approach:**
- ✅ **One-Time Setup**: Only ONE popup for initial spend permission
- ✅ **Persistent Permissions**: Works across browser sessions
- ✅ **Fully Composable**: Works with all SDK methods
- ✅ **Native Integration**: No custom transaction handling needed
- ✅ **Security**: Spend permissions limit risk exposure

## Chain Management

The SDK provides methods to manage and switch between different blockchain networks.

### initialize

Initialize the SDK with a wallet provider for multi-chain support.

```typescript
async initialize(walletProvider: IWalletProvider): Promise<void>
```

**Parameters:**
- `walletProvider`: Wallet provider implementing IWalletProvider interface

**Example:**
```typescript
import { EOAProvider } from '@fabstir/sdk-core';

const provider = new EOAProvider(window.ethereum);
await sdk.initialize(provider);
```

### getCurrentChainId

Returns the current active chain ID.

```typescript
getCurrentChainId(): number
```

**Returns:** Current chain ID (e.g., 84532 for Base Sepolia)

**Example:**
```typescript
const chainId = sdk.getCurrentChainId();
console.log('Current chain:', chainId); // 84532
```

### getCurrentChain

Returns the full configuration for the current chain.

```typescript
getCurrentChain(): ChainConfig
```

**Returns:** Complete chain configuration object

**Example:**
```typescript
const chain = sdk.getCurrentChain();
console.log('Chain name:', chain.name); // "Base Sepolia"
console.log('Native token:', chain.nativeToken); // "ETH"
console.log('Min deposit:', chain.minDeposit); // "0.0002"
```

### switchChain

Switch to a different supported chain.

```typescript
async switchChain(chainId: number): Promise<void>
```

**Parameters:**
- `chainId`: Target chain ID to switch to

**Throws:**
- `UnsupportedChainError`: If chain is not supported
- Error if wallet provider doesn't support chain switching
- `SDKError` `CHAIN_SWITCH_UNAUTHENTICATED` (before `authenticate()`), `CHAIN_SWITCH_IN_PROGRESS` (a switch is
  already running), `CHAIN_SWITCH_UNSUPPORTED` (the target chain lacks a registry address) — all refused BEFORE
  the wallet is asked to move; `CHAIN_SWITCH_FAILED` (`details = { from, to, cause }`) when the rebuild fails, after
  every manager has been restored to the previous chain (see the training section for the rollback contract)

**Example:**
```typescript
// Switch from Base Sepolia to opBNB testnet
await sdk.switchChain(5611);

// Managers automatically reinitialize for the new chain
const paymentManager = sdk.getPaymentManager();
// Now operates on opBNB
```

## Wallet Providers

The SDK supports multiple wallet provider types through the IWalletProvider interface.

### IWalletProvider Interface

```typescript
interface IWalletProvider {
  // Connection management
  connect(chainId?: number): Promise<void>;
  disconnect(): Promise<void>;
  isConnected(): boolean;

  // Account management
  getAddress(): Promise<string>;
  getDepositAccount(): Promise<string>;

  // Chain management
  getCurrentChainId(): Promise<number>;
  switchChain(chainId: number): Promise<void>;
  getSupportedChains(): number[];

  // Transactions
  sendTransaction(tx: TransactionRequest): Promise<TransactionResponse>;
  signMessage(message: string): Promise<string>;

  // Capabilities
  getCapabilities(): WalletCapabilities;
}
```

### EOAProvider (MetaMask/Rainbow)

Standard Ethereum wallet provider for browser extensions.

```typescript
import { EOAProvider } from '@fabstir/sdk-core';

const provider = new EOAProvider(window.ethereum);
await provider.connect(84532); // Connect to Base Sepolia

const capabilities = provider.getCapabilities();
// {
//   supportsGaslessTransactions: false,
//   supportsChainSwitching: true,
//   supportsSmartAccounts: false,
//   requiresDepositAccount: false
// }
```

### SmartAccountProvider

Smart contract wallet provider with gasless transaction support.

```typescript
import { SmartAccountProvider } from '@fabstir/sdk-core';

const provider = new SmartAccountProvider({
  bundlerUrl: 'https://bundler.base.org',
  paymasterUrl: 'https://paymaster.base.org'
});

await provider.connect();

const capabilities = provider.getCapabilities();
// {
//   supportsGaslessTransactions: true,
//   supportsChainSwitching: false,
//   supportsSmartAccounts: true,
//   requiresDepositAccount: true
// }
```

### WalletProviderFactory

Factory for auto-detecting and creating wallet providers.

```typescript
import { WalletProviderFactory } from '@fabstir/sdk-core';

// Auto-detect available provider
const provider = await WalletProviderFactory.createProvider('eoa');

// Or specify type
const eoaProvider = await WalletProviderFactory.createProvider('eoa', window.ethereum);
const smartProvider = await WalletProviderFactory.createProvider('smart-account', config);
```

## Session Management

The SessionManager handles LLM session lifecycle, streaming responses, and context preservation.

### Session keys, reconnects, and the wire log (1.38.2–1.38.4)

Encryption state is **per session and per connection**, and the SDK enforces both:

- **Per-session keys.** The node registers one key per session; the SDK holds a matching map.
  Frames are decrypted with the key of the session stamped on them (`session_id`), outgoing
  prompts are encrypted — and replay-protected — under the key of the session the call was made
  for, init acks are correlated by `session_id`, and concurrent init handshakes are serialized.
  Multiple sessions on one SessionManager cannot cross their keys.
- **Keys die with their connection.** `WebSocketClient` counts connection generations; a silent
  reconnect invalidates the session key (the node has no session on the new connection), rejects
  in-flight encrypted requests immediately with `SESSION_KEY_INVALIDATED` (`retryable: true` —
  the prompt was never answered, nothing was billed; resend deliberately), and discards frames
  queued for the dead connection instead of replaying them. The next send re-initializes.
- **The wire log.** Key attribution is observable end to end as `[SDK:wire]` console lines —
  `mint`, `encrypt`, `decrypt`, and ignored-ack events, each carrying an 8-hex SHA-256 key
  fingerprint (identifies a key without revealing it) plus session id and `scoped|legacy`
  source. One fingerprint per session across mint → encrypt → decrypt is health; two is a bug
  report that writes itself.
- **No re-init on nodes that keep keys per connection (1.39.20).** Before each prompt
  (`sendPromptStreaming`), `uploadVectors`, `searchVectors` and `generateImage`, the SDK used to re-send the
  encrypted session init on the shared connection. A re-init replaces the session's key, so a reply
  still streaming on that session lost its key and was cut short. On a node reporting
  `session-job-completion` (8.62+), which keeps a session's key for the connection until it closes,
  the re-init is skipped when the connection is unchanged, belongs to this session and already holds
  its key, and no LoRA staging failure is recorded (a re-init is what stages the adapter again). A
  replacement socket always gets an init. Older nodes, and a failed `/v1/version` probe, keep the re-init.
  `SDK_CAPABILITIES.sharedConnectionKeyReuse`.
- **`getConnectionGeneration()` (1.39.20)** on `SessionManager` returns a number that increases on
  every open of the shared connection, whether a reconnect or a replacement socket, or `undefined`
  with no shared connection (or one not yet open). The node drops a connection's keys and RAG vectors
  when it closes, so key a "vectors already sent" record on it and re-send when it changes.
- **A refused init keeps the node's code (1.39.20).** `SESSION_INIT_ERROR` carries
  `details { nodeCode, sessionId }`, e.g. `nodeCode: 'SESSION_AUTH_DENIED'` from a vault host.

### Get SessionManager

```typescript
const sessionManager = sdk.getSessionManager();
```

### startSession

Creates a new LLM session with blockchain job creation.

```typescript
async startSession(
  model: string,
  provider: string,
  config: SessionConfig
): Promise<{
  sessionId: bigint;
  jobId: bigint;
}>
```

**Parameters:**
```typescript
interface SessionConfig {
  depositAmount: string;     // USDC amount as string (e.g., "1.0" for $1)
  pricePerToken: number;     // Price per token (e.g., 200)
  duration: number;          // Session duration in seconds (e.g., 3600)
  proofInterval: number;     // Checkpoint interval in tokens (e.g., 100)
  proofTimeoutWindow?: number; // Proof timeout window in seconds (60-3600, default: 300)
  encryption?: boolean;      // Enable end-to-end encryption (default: true)
```

**Example:**
```typescript
const { sessionId, jobId } = await sessionManager.startSession(
  '0x0b75a2061e70e736924a30c0a327db7ab719402129f76f631adbd7b7a5a5bced', // Model hash
  '0x4594F755F593B517Bb3194F4DeC20C48a3f04504', // Provider address
  {
    depositAmount: "1.0",    // $1 USDC minimum per session
    pricePerToken: 200,      // $0.20 per MILLION tokens (USD_per_million × PRICE_PRECISION=1000); cost = tokens × pricePerToken / 1000 in USDC base units (6dp)
    duration: 3600,          // 1 hour session timeout
    proofInterval: 100,      // Checkpoint every 100 tokens
    proofTimeoutWindow: 300, // 5 min proof timeout (60-3600, default: 300)
    encryption: true         // Enable E2EE (default, can be omitted)
  },
  'http://localhost:8080'   // Optional: Host WebSocket endpoint
);
```

**Encryption Notes:**
- **Default Behavior**: Sessions use end-to-end encryption by default (Phase 6.2)
- **Zero Cost**: Encryption is client-side with negligible performance impact (~1-2ms per message)
- **Privacy First**: All messages and session data encrypted using ephemeral-static ECDH + XChaCha20-Poly1305
- **Opt-Out**: Set `encryption: false` to explicitly disable (for debugging/testing only)

```typescript
// Explicitly disable encryption (not recommended)
const { sessionId } = await sessionManager.startSession(model, provider, {
  ...config,
  encryption: false  // Opt-out of encryption
});
```

**Host and endpoint before funding (1.39.10):**
- **Explicit host, no endpoint** (`config.host`, no `config.endpoint`): the endpoint is the host's `apiUrl` from the
  NodeRegistry, after the endpoint transform. Before 1.39.10 the session kept no endpoint and later calls fell back to
  `http://localhost:8080`. A host that is not active, has no `apiUrl` or does not serve the model is refused with
  `HOST_NOT_AVAILABLE` (`details.host`). Note: `HostManager` reads a registry RPC failure as "not registered", so an
  outage also surfaces as "not an active registered host".
- **Liveness**: a host the SDK chose (AUTO) or whose endpoint it looked up must answer `GET {endpoint}/v1/health`
  within 3 s **before anything is funded**. An explicit host that does not answer → `HOST_UNREACHABLE`
  (`details: { host, endpoint }`). In AUTO mode a host that does not answer is skipped and selection runs again over
  the rest (a host with no `apiUrl` is skipped too); if none answers → `NO_HOSTS_AVAILABLE`
  (`details.unreachable: [{ host, endpoint }]`). "Answers" means a 2xx whose JSON has a `status`: `degraded` and
  `unhealthy` hosts answer and are used; a proxy's 404/500, a page without a status, or a node older than 8.39.0
  (no `/v1/health`) does not. From an https page an `http://` apiUrl is blocked as mixed content, so it reads as
  not answering too.
- **An endpoint you pass** (`config.endpoint`) is not probed, with or without a host (with no host, AUTO picks the
  host and the endpoint transform still applies to your endpoint, as before 1.39.10). Callers that
  pass one (LTX `generate`/`createLtxSession` with `endpoint`, training, the helper) keep their behaviour. Callers that
  pass a host but no endpoint — `TranscodeManager.createTranscodeJob`, `createLtxSession` without `endpoint` — now get
  the registry endpoint and the probe instead of the localhost default.
- Flags: `SDK_CAPABILITIES?.hostEndpointFromRegistry`, `SDK_CAPABILITIES?.hostLivenessBeforeFunding`.

### sendPrompt

Sends a prompt to the LLM and receives response. **Legacy HTTP route.** It posts to `/v1/inference`, which
takes a job id past no session gate; from node 8.54.0 hosts configured with fiat vault addresses refuse it
outright (`403 SESSION_AUTH_DENIED`), and its request shape serialises `jobId` as a string the node's
deserialiser rejects (`422`). Billed inference is the encrypted WebSocket with the authorisation posted first —
use `sendPromptStreaming`.

```typescript
async sendPrompt(
  sessionId: bigint,
  prompt: string
): Promise<string>
```

**Example:**
```typescript
const response = await sessionManager.sendPrompt(
  sessionId,
  "What is the capital of France?"
);
```

### sendPromptStreaming

Sends a prompt and receives streaming response via WebSocket.

```typescript
async sendPromptStreaming(
  sessionId: bigint,
  prompt: string,
  onToken?: (token: string) => void,
  options?: PromptOptions
): Promise<string>
```

**PromptOptions:**
```typescript
interface PromptOptions {
  images?: ImageAttachment[];
  thinking?: ThinkingMode;
  temperature?: number;              // default 0.7
  maxTokens?: number | null;         // 1.39.40: omitted → 32768 (LLM_MAX_TOKENS overrides; was 4000); null → no max_tokens sent,
                                     // the node's own default (4000 before node 8.67.7, the remaining context from it).
                                     // null: encrypted sessions on sendPromptStreaming only; REST and unencrypted
                                     // prompts refuse it (MAX_TOKENS_REQUIRED).
  seed?: number;                     // 1.39.42: sampling seed, a whole number 0..4294967294 (else INVALID_PARAMETER before
                                     // contact). Absent: the node draws a random one. Node 8.67.11+ reads it.
  imageIntent?: boolean;             // 1.39.41: false = never route this prompt to image generation by its text
                                     // (default: checked, as before; a prompt starting "Render …"/"Draw …" goes to generateImage)
  onTokenUsage?: (usage: TokenUsageInfo) => void;
  onImageGenerated?: (result: ImageGenerationResult) => void;
  rawQuery?: string;
  webSearch?: boolean;               // 1.39.20: force web search on/off for this prompt (images still turn it off)
  conversationLog?: boolean;         // false: this exchange is not written to the conversation log
  signal?: AbortSignal;
  onContextWarning?: (usage: TokenUsageInfo) => void;
  contextWarningThreshold?: number;  // default 0.8
  onSessionInit?: (info: SessionInitInfo) => void;   // 1.39.39: before each chat prompt is sent (see getSessionInitInfo)
  onHistoryCompaction?: (info: HistoryCompactionInfo) => void;   // 1.39.44: the host started summarising earlier messages
}
```

**TokenUsageInfo:**
```typescript
interface TokenUsageInfo {
  llmTokens: number;
  vlmTokens: number;
  imageGenTokens: number;
  totalTokens: number;
  promptTokens?: number;          // from node usage.prompt_tokens
  contextWindowSize?: number;     // from node usage.context_window_size
  contextUtilization?: number;    // 0.0-1.0 ratio
  finishReason?: 'stop' | 'length' | 'cancelled';
  historyMessagesHeld?: number;   // 1.39.39, node 8.67.6: messages the host held for the session when it built the prompt
  historyMessagesUsed?: number;   // …and how many of them the model was given (always the most recent)
  historyMessagesSummarised?: number;   // 1.39.44, node 8.68.0: …and how many (the oldest) a host-written summary stands for
  imageTokens?: number;           // 1.39.46, node 8.69.0: context the images in this turn's input take (NOT billed)
  imagesCarried?: number;         // …and how many images a regenerate took over from the message it redid
}
```

**Images read by the host's own model (1.39.46; node 8.69.0).** On a host whose chat model reads images itself
(no VLM sidecar), a turn whose input holds images carries `imageTokens`: the context those images take, the new
message's and any the host still holds from earlier messages of the chat. Images are not billed: `imageTokens` is not
in `totalTokens`, and it is not `imageGenTokens` (image generation). `imagesCarried` is how many images a regenerate
took over (resend the same text without `images` and the host keeps the message's images). Each is present only when
the host sent a valid count: absent on a turn without images and on older hosts, so never read absent as 0. On such a
host `vlmTokens` is 0.

**What the host holds and what the model saw (1.39.39; node 8.67.6).** `historyMessagesHeld` and
`historyMessagesUsed` come from the host's `stream_end` (`usage.history_messages_held` / `history_messages_used`). One
message is one stored user turn or one stored reply, counted before the new turn is added.

- **`undefined` means unknown, never 0.** An older host sends neither; a prompt the host answers without the stored
  conversation sends neither. `0` held means the host holds nothing for the session (a new session, or the host
  restarted): the model saw only what this prompt carried.
- They are reported only as a valid pair (both non-negative integers, used ≤ held), or not at all.
- `used < held`: the model did not see the start of the conversation. `used === held`: it saw all the host holds.
- The REST route has no `stream_end` and reports neither.

**When the host summarises a long chat (1.39.44; node 8.68.0).** A host with summarising on (see
`getHostHistorySettings`) does not just drop the oldest messages once a chat passes seven eighths of the model's
window: it writes a summary of them, and the model sees the summary followed by the recent messages word for word.
This happens about once per half window of new conversation (57,000 tokens on a 131,072-token host), inside the turn
that crosses the line. The summary is not billed. Encrypted WebSocket chat only.

- `historyMessagesSummarised` (`usage.history_messages_summarised`): how many of the held messages, the oldest ones,
  the summary in this turn's input stands for. `0`: no summary was used. `undefined`: unknown, never 0 (a host before
  8.68.0, or a reply without the held/used pair, such as an aside). Reported only beside the held/used pair, and only when `summarised + used ≤ held`; a reply whose three
  counts contradict each other reports none of them. Show "earlier messages were summarised" when it is above 0.
- A summary keeps what a document was and its key points, not its text: go on sending a document again when the
  message that carried it is not among the `historyMessagesUsed` most recent ones.
- `onHistoryCompaction({ state: 'started', at })` is called when the host starts writing the summary, before the first
  token (show "Summarising earlier messages", clear it on the first token: there is no "done" call). At most once per
  prompt; a frame after the first token, for another session or in another state is ignored. A callback that throws
  is logged and does not stop the prompt.
- The turn that writes a summary starts later (first token after about 78 s measured on the UK host, against 24–30 s
  for an ordinary turn of that size). When the host's frame arrives the SDK gives the first token its full allowance
  again (180 s; 480 s with a staged LoRA), once per prompt, so such a turn is not cut off at 180 s. From node 8.68.1
  the frame carries the host's summary time limit (`limit_secs`, 10..600); the SDK then allows that limit on top of
  the allowance, from the frame (1.39.45). Without it (8.68.0), or with a value outside 10..600, the allowance alone.

```typescript
try {
  await sessionManager.sendPromptStreaming(sessionId, text, (token) => { hideSummarising(); render(token); }, {
    onHistoryCompaction: () => showSummarising(),   // "Summarising earlier messages"
    onTokenUsage: (u) => { if ((u.historyMessagesSummarised ?? 0) > 0) showSummarisedNotice(u.historyMessagesSummarised); },
  });
} finally {
  hideSummarising();   // no token comes on an error, a stop, or without streaming
}
```

**Example:**
```typescript
const response = await sessionManager.sendPromptStreaming(
  sessionId,
  "Tell me a story",
  (token) => process.stdout.write(token),
  {
    onTokenUsage: (usage) => {
      console.log(`Context: ${Math.round((usage.contextUtilization ?? 0) * 100)}%`);
      if (usage.finishReason === 'length') {
        console.log('Response was truncated (max_tokens reached).');
      }
    },
    contextWarningThreshold: 0.75,
    onContextWarning: (usage) => {
      console.warn(`Context ${Math.round(usage.contextUtilization! * 100)}% full — trim history soon`);
    }
  }
);
```

### submitCheckpoint

Submits a checkpoint proof for token usage.

```typescript
async submitCheckpoint(
  sessionId: bigint,
  proof: CheckpointProof
): Promise<string>
```

**Parameters:**
```typescript
interface CheckpointProof {
  checkpointNumber: number;
  tokensUsed: number;
  proofData: string;        // 64-byte proof minimum
  timestamp: number;
}
```

### closeUnsubmittedSession (1.39.29)

Ends a session the host has not been told about, such as a funded or adopted session abandoned before its first job.
`endSession` only ends it locally, so the host never hears of it, and the deposit waits for the session's timeout.

```typescript
const outcome = await sessionManager.closeUnsubmittedSession(sessionId);   // bigint | string
// 'closed': the host was given the session start and then the close; it completes the session with nothing billed
// 'already-settled': the chain or the node had already settled it; no connection was made
// 'deferred' (1.39.35): another connection, such as another tab, or work in flight still holds the session; the host
//             completes it when the last one closes, not now. Ended here all the same; do not show it as refunded yet
```

- `'deferred'` needs node 8.67.1 or later, whose `session_init_ack` carries `other_connections` and `work_in_flight`
  (feature `init-ack-connection-count`). On an older node the result is `'closed'` as before. This SDK's own shared
  connection to the same session is not counted as "another", because this call closes it too. Capability flag:
  `SDK_CAPABILITIES.closeUnsubmittedDeferred`.

- It runs the same encrypted session start a job makes (connect, `encrypted_session_init`, the host's ack), with every
  job guard: active session, endpoint, storage region, the settled read. It then closes the connection cleanly. It
  sends no prompt and no job frame. The host completes a session whose last connection closes with nothing in flight.
- If this SDK already holds the shared connection for the session, that connection is closed instead (no second one).
- The session is `'ended'` afterwards. Use this instead of `endSession`, not after it: an ended session is refused.
- Refused before any connection: `SESSION_NOT_FOUND`, `SESSION_NOT_ACTIVE`, `SESSION_NO_ENDPOINT`,
  `REGION_HOST_NOT_ALLOWED`, and `SESSION_JOB_IN_FLIGHT` (it takes the session's job slot while it runs, so no job's
  key is replaced).
- A failed init (no ack, or an error) throws, closes its connection and leaves the session active, so the call can be
  retried.
- If another connection for the session is open elsewhere (another client), the host leaves completion to that one.
- `SDK_CAPABILITIES.closeUnsubmittedSession`.

### completeSession

Completes a session and triggers payment distribution.

**`completeSession(id)` and `endSession(id)` release only session `id` (1.39.20).** They drop `id`'s key. They close the
shared socket only when `id` owns it (a socket is owned from the moment it is created, so one still connecting for
another session is safe), and with it reject the RAG/search requests waiting on that
socket (`SESSION_ENDED`). Ending one session no longer closes another session's socket or clears its key, and a socket
another session opens while the close is in progress is kept. `SDK_CAPABILITIES.sessionEndScoped`.

**No new work on a session the node may have settled (1.39.21).** The node settles a session on its own, and tells the
client nothing. It does so when the session's last connection closes, after the last billed transcode on a live
connection (60 s later), after an LTX completion, or at expiry. A prompt or image on a settled session would be answered
unbilled. So after any event that can lead to a settlement, the SDK reads the session's status on chain before new work.
The events are:
- a job ending (a failed one marks the session until it is seen settled);
- a job's socket closing;
- the chat socket reconnecting, being replaced, or closed for another session;
- `pauseSession`, a failed `completeSession`;
- a session adopted with `registerExternalSession` or `registerDelegatedSession`, or restored from its log.

New work means `sendPrompt`, `sendPromptStreaming`, `streamResponse`, `uploadVectors`, `searchVectors`, `webSearch`,
`generateImage`, and transcode, LTX and training submits. `fetchTranscodeResult` is not gated, since it serves settled
sessions.
- Settled: `SESSION_NOT_ACTIVE` with `details { reason: 'SETTLED_ON_CHAIN', sessionId, status, retryable: false }`. The
  session is marked `completed`. Open a new session.
- Unreadable (RPC down, no reader): `SESSION_STATUS_UNREADABLE`, `details.retryable: true`. Nothing is sent; retry. A
  session on another chain than the SDK's reader gets `retryable: false`, `reason: 'CHAIN_MISMATCH'`.
- Active: the work goes ahead. For 20 minutes after the event (`SessionManager.SETTLE_HORIZON_MS`, covering the node's
  longest settle path with its retries), each new call reads again; after a failed job, until the session is seen
  settled. A fresh `startSession` session is not read. Each read is one `eth_call`, with a 30 s timeout.
LTX and training keep both codes as their own (`LtxError` / `TrainingError` codes `SESSION_NOT_ACTIVE` and
`SESSION_STATUS_UNREADABLE`, with the session ids). They are not `GENERATION_FAILED` or `ESTIMATE_MISMATCH`. For training:
- settled → `requiresFreshSession` is true;
- unreadable → `consumed: false` and `isRetryable`.
Neither is re-shopped to another host. The status is checked again right before each frame is sent, so a session another
call has just found settled is not used.

`SDK_CAPABILITIES.settledSessionGuard`. A read inside a settlement the node has decided but not yet sent can still see
Active. From 1.39.22, nodes reporting `session-settled-notice` close that gap (below).

**The node's settled notice and refusal (1.39.22, node 8.63.0 `session-settled-notice`).** Such a node announces each
settlement it decides with a `session_settled` frame on every connection carrying the session (and right after an init
on a session it has settled), and refuses new work on it with `SESSION_SETTLED`. The SDK settles the session locally from
either. Later work is refused with `SESSION_NOT_ACTIVE`, `details { reason: 'SETTLED_BY_NODE', nodeReason, nodeCode:
'SESSION_SETTLED' }` (`nodeReason`: `last_connection_closed`, `work_finished`, `ltx_finished`, `training_finished`,
`expired`, `settled_on_chain`, `completion`, or `refused`). Work already in flight is not aborted by a notice.
- Vector uploads and searches refused this way fail at once (the refusal is matched by session, not by request id).
- LTX: `LtxError` `SESSION_NOT_ACTIVE`. Training: `TrainingError` `SESSION_NOT_ACTIVE` (fresh session, not re-shopped).
- A transcode keeps its `TranscodeError` (`details.nodeCode: 'SESSION_SETTLED'`), and the session is settled locally.

On such a node the chain is read only for what the node cannot see: one read per event (no 20 minute re-reads, no sticky
marks), plus a read on every new connection (a node restart forgets what it settled), after any node error on the
session, after 10 minutes idle (`SessionManager.SETTLED_NOTICE_IDLE_MS`), and for adopted or restored sessions. REST
inference (`sendPrompt`, `streamResponse`) keeps the 1.39.21 rules unless the node also reports `session-settled-rest`
(below). Nodes without the marker are unchanged. `SDK_CAPABILITIES.settledNotice`.

**REST inference (1.39.23).** `sendPrompt` and `streamResponse` call `/v1/inference`.
- **Request body.** Before 1.39.23 the body sent `jobId` as a string, which the node rejects (422), so REST inference
  never worked. The body now sends `session_id`, a numeric `job_id` and `chain_id`, and reads the node's `content`.
- **409 `SESSION_SETTLED`.** On a node reporting `session-settled-rest` (8.63.1), the node answers this for a settled
  session. The SDK settles the session and throws `SESSION_NOT_ACTIVE` with `details { reason: 'SETTLED_BY_NODE',
  httpStatus: 409 }`. On such a node REST prompts also need only one chain read per event.
- **403 `SESSION_AUTH_DENIED`.** A host serving card-paid sessions refuses REST inference outright. The SDK throws
  `SESSION_AUTH_DENIED`, `details.httpStatus: 403`. Use `sendPromptStreaming` on those hosts.
- **Vector refusals.** A vector refusal from 8.63.1 echoes `requestId` and fails only that request.

`SDK_CAPABILITIES.settledRest`.

```typescript
async completeSession(
  sessionId: bigint,
  totalTokens: number,
  finalProof: string
): Promise<string>
```

### uploadVectors (Host-Side RAG)

Uploads vectors to the host node's session memory via WebSocket for RAG functionality.

```typescript
async uploadVectors(
  sessionId: string | BigInt,
  vectors: Vector[],
  replace?: boolean
): Promise<UploadVectorsResult>
```

**Parameters:**
- `sessionId`: Active session ID
- `vectors`: Array of vector objects with id, vector (384-d), and metadata
- `replace`: If true, replace all existing vectors (default: false)

**Returns:**
```typescript
interface UploadVectorsResult {
  uploaded: number;   // the node's own counts, summed over batches (1.39.20)
  rejected: number;
  errors: string[];   // the node's messages for rejected vectors, plus "Batch N failed: …" for a batch that was not answered
}
```

The node answers each batch with `status` `success`, `partial` or `error` and its own `uploaded` / `rejected` /
`errors`. Before 1.39.20 a partial or failed batch was reported as `rejected: 1, errors: []`. An answer without those
counts throws `UPLOAD_RESPONSE_MALFORMED`, with `details { batch, uploadedSoFar, rejectedSoFar, errorsSoFar }` from the
batches already confirmed. A batch that gets no answer at all (timeout, closed socket) still counts all
its vectors as rejected. `SDK_CAPABILITIES.uploadVectorsNodeCounts`.

`sendPrompt` and `sendPromptStreaming` on a session without encryption sent the session id in place of the prompt
before 1.39.20; they now send the prompt as given (add any RAG context to it yourself, as with encrypted sessions).

**Example:**
```typescript
// Convert document chunks to vectors
const vectors = chunks.map((chunk, i) => ({
  id: `chunk-${i}`,
  vector: chunk.embedding,  // 384-dimensional array
  metadata: { text: chunk.text, index: i, source: 'doc.pdf' }
}));

// Upload to host (auto-batched at 1K vectors)
const result = await sessionManager.uploadVectors(sessionId, vectors);
console.log(`Uploaded ${result.uploaded} vectors`);
```

**Notes:**
- Vectors stored in session memory on host node (Rust)
- Auto-batched: 1000 vectors per WebSocket message
- Auto-cleanup: Vectors deleted when session ends
- No persistence: Host is stateless

### searchVectors (Host-Side RAG)

Searches for similar vectors on the host node via WebSocket.

```typescript
async searchVectors(
  sessionId: string | BigInt,
  queryVector: number[],
  k?: number,
  threshold?: number
): Promise<SearchResult[]>
```

**Parameters:**
- `sessionId`: Active session ID
- `queryVector`: Query embedding (384 dimensions)
- `k`: Number of results to return (default: 5, max: 20)
- `threshold`: Minimum similarity score (default: 0.2, range: 0.0-1.0)

**Returns:**
```typescript
interface SearchResult {
  id: string;
  score: number;           // Cosine similarity (0-1)
  metadata: Record<string, any>;
  vector?: number[];       // Optional: include full vector
}
```

**Example:**
```typescript
// Generate query embedding
const queryEmbedding = await embeddingService.embed('What is RAG?');

// Search with production-tested threshold
const results = await sessionManager.searchVectors(
  sessionId,
  queryEmbedding,
  5,    // topK: return top 5 results
  0.2   // threshold: 0.2 works best with all-MiniLM-L6-v2 (not 0.7!)
);

results.forEach(r => {
  console.log(`Score: ${r.score.toFixed(3)}, Text: ${r.metadata?.text}`);
});
```

**Threshold Selection Guide:**
- **0.0**: Accept all results (debugging only)
- **0.2**: Balanced filtering (recommended for production)
- **0.4**: Strict filtering (may miss relevant results)
- **0.7**: Too strict (returns 0 results with all-MiniLM-L6-v2)

**Performance:** ~100ms for 10K vectors (Rust implementation)

### askWithContext (RAG Helper)

Helper method that combines embedding generation, vector search, and context injection.

```typescript
async askWithContext(
  sessionId: string | BigInt,
  question: string,
  topK?: number
): Promise<string>
```

**Parameters:**
- `sessionId`: Active session ID
- `question`: User's question
- `topK`: Number of context chunks to retrieve (default: 5)

**Returns:** Enhanced prompt with RAG context injected

**Example:**
```typescript
// Automatic workflow: embed → search → format
const enhanced = await sessionManager.askWithContext(
  sessionId,
  'What are the key findings?',
  3  // Retrieve top 3 relevant chunks
);

// Send enhanced prompt to LLM
await sessionManager.sendPromptStreaming(sessionId, enhanced, (token) => {
  process.stdout.write(token);
});
```

**Context Format** (1.39.2 — the same block the UI writes, so web search is decided on the question alone):
```
--- Relevant Information from Knowledge Base ---
<text from metadata>

<text from metadata>
--- End of Knowledge Base Context ---

<original question>
```

**Notes:**
- Falls back to original question if no results found
- Automatically handles embedding generation
- Uses production-tested threshold (0.2)

### getSessionHistory

Retrieves conversation history for a session.

```typescript
async getSessionHistory(
  sessionId: bigint
): Promise<{
  prompts: string[];
  responses: string[];
  timestamps: number[];
  tokenCounts: number[];
}>
```

### resumeSession / pauseSession (refused since 1.39.34)

```typescript
async resumeSession(sessionId: bigint): Promise<void>   // always rejects
async pauseSession(sessionId: bigint): Promise<void>    // always rejects
```

Both reject with `SDKError` `SESSION_PAUSE_UNSUPPORTED` (`retryable: false`), change nothing and contact no host. The
host protocol has no pause: closing a session's connection makes the host settle it and refund the unused deposit, so a
paused session could never be resumed. Before 1.39.34, `pauseSession` closed the shared connection, whichever session
it served, and `resumeSession` dialled the host's wallet address as a host name. Use `endSession` to end a session;
to keep one, keep its connection open. `resumeSessionWithChain`, which restores a stored session into memory, is
unchanged.

### generateEmbeddings

Generates vector embeddings for document content using the host's embedding model. Part of the **deferred embeddings workflow** where documents are uploaded without embeddings and processed later during an active session.

```typescript
async generateEmbeddings(
  sessionId: bigint,
  fileContent: string,
  options?: {
    chunkSize?: number;
    chunkOverlap?: number;
    chainId?: number;
  }
): Promise<Vector[]>
```

**Parameters:**
- `sessionId` - Active session ID (must be started with a host)
- `fileContent` - Raw document text to chunk and embed
- `options.chunkSize` - Characters per chunk (default: 512)
- `options.chunkOverlap` - Overlap between chunks (default: 50)
- `options.chainId` - Blockchain chain ID (default: from session)

**Returns:** Array of vectors with embeddings and metadata

**Throws:**
- `SESSION_NOT_FOUND` - Session does not exist
- `SESSION_INACTIVE` - Session must be active
- `INVALID_CONTENT` - No valid chunks generated
- `EMBEDDING_TIMEOUT` - Operation exceeded 120 seconds
- `NETWORK_ERROR` - Failed to reach host embedding endpoint
- `EMBEDDING_FAILED` - Host returned error response

**Example:**
```typescript
// 1. Start session with host
const { sessionId } = await sessionManager.startSession({
  hostUrl: 'http://localhost:8080',
  jobId: 123n,
  modelName: 'llama-3',
  chainId: ChainId.BASE_SEPOLIA
});

// 2. Read document content
const fileContent = await file.text();

// 3. Generate embeddings via host
const vectors = await sessionManager.generateEmbeddings(
  sessionId,
  fileContent,
  {
    chunkSize: 512,      // Characters per chunk
    chunkOverlap: 50     // Overlap for context continuity
  }
);

console.log(`Generated ${vectors.length} embeddings`);
// vectors[0].values = [0.12, -0.45, ...] // 384D embedding
// vectors[0].metadata.text = "chunk text..."
// vectors[0].metadata.chunkIndex = 0
// vectors[0].metadata.model = "all-MiniLM-L6-v2"

// 4. Add to vector database
await vectorRAGManager.addVectors(databaseName, vectors);
```

**Architecture:**
- Calls host's `/v1/embed` endpoint (requires active session)
- Uses `all-MiniLM-L6-v2` model (384 dimensions)
- Automatic chunking with overlap for semantic continuity
- 120-second timeout for large documents
- Returns vectors ready to add to VectorRAGManager

**When to Use:**
- **Deferred embeddings workflow**: Upload documents without embeddings, process during session
- **Background processing**: Generate embeddings after document upload
- **Progress tracking**: Show real-time progress as chunks are embedded
- **Host-side processing**: Leverage host's GPU/CPU for embedding generation

**See Also:**
- `VectorRAGManager.getPendingDocuments()` - Get documents awaiting embeddings
- `VectorRAGManager.updateDocumentStatus()` - Update document embedding status

### getLastTokenUsage

Returns the token usage info from the last completed prompt for a session.

```typescript
getLastTokenUsage(sessionId: bigint): TokenUsageInfo | undefined
```

From 1.39.49:
- **Cleared when a turn is sent.** It reads `undefined` while a reply streams, and stays `undefined` if the turn
  reports no usage. It never holds the previous reply's usage for the current turn.
- **Stop reports the stopped turn's usage.** On Stop (`options.signal`), the chat paths send `stream_cancel` and read
  the host's cancelled `stream_end` for up to 3 s, so `onTokenUsage` and `getLastTokenUsage` report the stopped turn's
  own usage. The call resolves with the reply as it stood at Stop: chunks that arrive later are not added and not
  passed to `onToken`.
- On node 8.71.0 a cancelled turn's `tokens_used` counts the chunks sent, and the amount billed may be a few tokens more.
  From node 8.72.0 (marker `cancelled-turn-bills-sent`, tool-calling contract 1.1) the two are equal.
- Capability flag: `SDK_CAPABILITIES.stopReadsCancelledUsage`.

**Example:**
```typescript
const usage = sessionManager.getLastTokenUsage(sessionId);
if (usage) {
  console.log(`Last prompt used ${usage.totalTokens} tokens`);
  console.log(`Context: ${Math.round((usage.contextUtilization ?? 0) * 100)}%`);
}
```

`getLastTokenUsage` is the last **completed** reply's usage. After a reply that was aborted, or that produced no
usage, it still returns the earlier reply's values, `historyMessagesHeld` / `historyMessagesUsed` included. For a
reply's own values use `onTokenUsage`.

### getSessionInitInfo (1.39.39)

What the host said when the session was last initialised with it (node 8.67.6 `session_init_ack`).

```typescript
getSessionInitInfo(sessionId: bigint | string): SessionInitInfo | undefined

interface SessionInitInfo {
  historyMessagesHeld?: number;   // messages the host holds for the session at that moment; undefined = unknown, never 0
  at: number;                     // when the host's acknowledgement arrived (ms since the epoch)
}
```

- Returns `undefined` when no initialisation has been acknowledged for the session in this SDK instance, and after
  the session is ended.
- The SDK initialises a session inside the prompt call, immediately before it sends the prompt; there is no separate
  step. The value is in place before the prompt frame goes out, and `PromptOptions.onSessionInit` is called with it
  before each chat prompt is sent. It cannot change the prompt already being sent.
- Every initialisation replaces it, whichever call ran it (a prompt, a vector upload, an image, a job on its own
  connection). One that reports no count leaves `historyMessagesHeld` undefined, not the earlier number.
- On a host that keeps a connection's key there is one initialisation per connection, so the value can be old: read
  `at`. The counts on each reply (`TokenUsageInfo`) are the current ones.
- `onSessionInit` is not called on an unencrypted session, or when a prompt is routed to image generation;
  `getSessionInitInfo` is right in every case.

### getContextInfo

Returns context window utilization info for a session. Returns `null` if no prompt has been sent yet or the node didn't report context usage.

```typescript
getContextInfo(sessionId: bigint): ContextInfo | null
```

**ContextInfo:**
```typescript
interface ContextInfo {
  promptTokens: number;
  completionTokens: number;
  contextWindowSize: number;
  utilization: number;              // 0.0-1.0
  finishReason: 'stop' | 'length' | 'cancelled' | null;
}
```

**Example:**
```typescript
const ctx = sessionManager.getContextInfo(sessionId);
if (ctx && ctx.utilization > 0.9) {
  // Trim conversation history before next message
}
```

### Checkpoint Recovery

The SDK provides methods to recover conversation state from checkpoint data when sessions are interrupted.

#### recoverFromBlockchainEvents (Recommended)

Recovers conversation from blockchain ProofSubmitted events. This decentralized method does NOT require the host to be online - deltaCIDs are permanently recorded on-chain.

```typescript
async recoverFromBlockchainEvents(
  jobId: bigint,
  options?: CheckpointQueryOptions
): Promise<BlockchainRecoveredConversation>
```

**Parameters:**
- `jobId`: The job/session ID to recover
- `options`: Optional query options (block range)
  - `fromBlock`: Starting block (default: auto-calculated for RPC limits)
  - `toBlock`: Ending block (default: 'latest')

**Returns:**
```typescript
interface BlockchainRecoveredConversation {
  messages: Message[];           // Recovered conversation messages
  tokenCount: number;            // Total tokens from last checkpoint
  checkpoints: BlockchainCheckpointEntry[];  // On-chain checkpoint data
}
```

**Example:**
```typescript
// After a session timeout or disconnect
const recovered = await sessionManager.recoverFromBlockchainEvents(jobId);

console.log(`Recovered ${recovered.messages.length} messages`);
console.log(`Total tokens: ${recovered.tokenCount}`);
console.log(`From ${recovered.checkpoints.length} on-chain checkpoints`);

// Display recovered conversation
recovered.messages.forEach(msg => {
  console.log(`[${msg.role}]: ${msg.content}`);
});
```

**Features:**
- **Decentralized**: Works without host being online
- **Encrypted**: Automatically decrypts deltas using user's recovery key
- **On-chain**: Data permanently recorded in ProofSubmitted events
- **Block Range**: Auto-calculates safe block range to avoid RPC limits

**Error Codes:**
- `DELTA_FETCH_FAILED`: Could not fetch delta from S5 storage
- `DECRYPTION_FAILED`: Decryption failed (wrong key or tampered data)
- `SIGNER_NOT_AVAILABLE`: SDK not properly authenticated

#### recoverFromCheckpoints (Deprecated)

> **Deprecated**: Use `recoverFromBlockchainEvents()` instead for decentralized recovery.

Recovers conversation via HTTP API from the host node. Requires host to be online.

```typescript
async recoverFromCheckpoints(
  sessionId: bigint
): Promise<RecoveredConversation>
```

This method is kept for backward compatibility with pre-Phase 9 sessions.

### FC1.6 Session-Auth (vault / card-paid sessions)

For vault-paid (card-paid) sessions, a fiat service creates the session on-chain and returns an
**authorisation object**. The compute node gates its WebSocket to the exact client address the fiat
service authorised, so the browser must (1) know the address it will connect as **before** paying,
and (2) hand the node that authorisation over HTTP before opening the WebSocket.

Available in `@fabstir/sdk-core` **1.35.0+**.

#### getWsClientAddress

Returns the EOA the node recovers from the signature on `encrypted_session_init` — the **encryption-key**
address (S5-seed-derived), **not** the wallet address. Read this **before** calling the fiat service's
`POST /fiat/session`, so the same address is used in `/fiat/session`, `/v1/session-auth`, and the live
WebSocket (the handshake's one hard constraint).

```typescript
// On the SDK facade (EncryptionManager is intentionally not exported):
getWsClientAddress(): string   // EIP-55 checksummed; throws NOT_AUTHENTICATED before auth,
                               // ENCRYPTION_NOT_AVAILABLE in host-only mode

const clientAddress = sdk.getWsClientAddress();
// pass clientAddress to POST /fiat/session
```

#### SessionAuthorisation

The object the fiat service returns from `POST /fiat/session`, passed straight through with no mapping
(shape is locked to the wire response). Importable from the package entry point:

```typescript
import type { SessionAuthorisation } from '@fabstir/sdk-core';

interface SessionAuthorisation {
  scheme: string;        // 'fc1-session-auth-v1'
  signature: string;     // 0x… 65-byte recoverable secp256k1 (r||s||v)
  clientAddress: string; // the burner the WS connects with (lowercased)
}
```

#### postSessionAuth

Delivers the authorisation to the node's `POST <nodeHttpUrl>/v1/session-auth`. The SDK **relays**
verbatim — it never signs or computes the `FC1-SESSION-AUTH:` digest (that is the fiat service's job).

```typescript
async postSessionAuth(
  nodeHttpUrl: string,             // explicit http(s) base URL — no wss→https derivation
  sessionId: bigint | string,      // string must be decimal
  authorisation: SessionAuthorisation
): Promise<{ delivered: boolean }> // true on 200; false on a tolerated 404 (pre-FC1.6 node)
```

**Status semantics:** `200` → `{ delivered: true }`; `404` → `{ delivered: false }` (tolerated,
pre-FC1.6 node); `401` → throws `SESSION_AUTH_REJECTED` (backend-auth key mismatch — loud, do not
proceed to the WS); `400`/`5xx`/other → throws `SESSION_AUTH_FAILED`. A non-http(s) URL throws
`SESSION_AUTH_BAD_URL`; a non-decimal/negative sessionId throws `SESSION_AUTH_BAD_SESSION_ID`; an
unreachable node throws `SESSION_AUTH_UNREACHABLE` (cause preserved in `error.details.cause`).

```typescript
const sm = sdk.getSessionManager();
const { delivered } = await sm.postSessionAuth('https://node.example.com', sessionId, authorisation);
```

#### registerDelegatedSession (FC1.6 opt-in)

Adopts an externally-created session. Pass `authorisation` (+ required `nodeHttpUrl`) to deliver the
session-auth **before** any local state is written; on `401` the session is **not** registered. When
an EncryptionManager is active, `authorisation.clientAddress` is cross-checked (case-insensitive)
against `getWsClientAddress()` first — a mismatch throws `SESSION_AUTH_CLIENT_MISMATCH` (both addresses
in the message) before the POST.

```typescript
import type { DelegatedSessionConfig } from '@fabstir/sdk-core';

await sm.registerDelegatedSession({
  sessionId, jobId, hostUrl, hostAddress, model, chainId,
  depositAmount, pricePerToken, proofInterval, duration,
  authorisation,                       // FC1.6 opt-in
  nodeHttpUrl: 'https://node.example.com', // required when authorisation is present
});
```

> **Browser note (CORS):** calling `postSessionAuth` from a browser requires the node's
> `/v1/session-auth` route to send CORS headers. If the node cannot, use service-side delivery of the
> authorisation instead — the SDK surface is unchanged either way.

## Web Search Integration

The SDK provides automatic web search integration that enhances LLM responses with real-time information from the web. **Web search works seamlessly with both plaintext and encrypted sessions** (requires node v8.7.5+).

### Automatic Intent Detection

The SDK automatically detects when a prompt requires web search based on trigger patterns:

```typescript
// Triggers detected: "search for", "latest"
await sessionManager.sendPromptStreaming(sessionId, 'Search for latest NVIDIA GPU specs', onToken);
// → web_search: true (auto-enabled)

// No triggers detected
await sessionManager.sendPromptStreaming(sessionId, 'What is 2+2?', onToken);
// → web_search: false (no search overhead)
```

**Trigger Patterns** (`utils/search-intent-analyzer.ts`, case-insensitive, matched from the start of a word):
- Explicit: `search …`, `web search`, `look up`, `find online` / `find on the web` / `find me`, `google`, `bing`
- Time: `latest`, `recent(ly)`, `current(ly) news|price|specs|status|stock|weather|score`, `today('s)`,
  `this week|month|year`, `right now`, `up to date`, any year `2024`–`2029`
- News: `news about|on|regarding`, `headline(s)`, `update(s) on|about|regarding`
- Real-time: `stock price`, `weather in|for|today`, `sports score`, `exchange rate`, `compare … to|with current|latest|today`

**Only the user's text decides (1.39.2).** Detection reads `options.rawQuery` when given, else the text after the
**last** `--- End of Knowledge Base Context ---` marker (`RAG_CONTEXT_END_MARKER`), else the whole prompt. The search
query is built from the same text. So the documents in a RAG block never switch search on, and a chunk that quotes the
marker changes nothing — the last marker counts. Without the marker (and without `rawQuery`) the whole prompt decides,
as before. `SDK_CAPABILITIES?.searchIntentFromUserText` is `true` from 1.39.2.

```typescript
import { RAG_CONTEXT_START_MARKER, RAG_CONTEXT_END_MARKER } from '@fabstir/sdk-core';

const prompt = `${RAG_CONTEXT_START_MARKER}\n${chunks}\n${RAG_CONTEXT_END_MARKER}\n\n${userMessage}`;
await sessionManager.sendPromptStreaming(sessionId, prompt, onToken, { rawQuery: userMessage });
// → searches only if userMessage asks for it, with userMessage as the query
```

The SDK finds the documents by the end marker alone, and treats everything after the last one as the user's text.
So put only the user's text after it. If anything else follows the block (replayed history, an assistant turn, a
Harmony `<|end|>`, other context) — or the documents travel in another format — pass `rawQuery: userMessage`, which is
exact; otherwise that text decides too.

### Override Controls

The overrides are read from the **session**, and from 1.39.20 a prompt can force its own: `PromptOptions.webSearch`
`true` or `false` wins over the session config for that prompt (images still turn search off). Pass
`webSearch: false` on an extraction prompt instead of changing the session. (`sendPrompt`, the REST path, never searches
the web.) A delegated session takes the config at
registration: `registerDelegatedSession({ ..., webSearch: { forceDisabled: true } })`
(`SDK_CAPABILITIES.delegatedWebSearchConfig`). Set them when starting the session, or on the live session object before
a prompt:

```typescript
// At start
await sessionManager.startSession({ ...config, webSearch: { forceEnabled: true, maxSearches: 3 } });

// On a running session (registered/delegated sessions too)
sessionManager.getSession(String(sessionId))!.webSearch = { forceDisabled: true };
```

| Field | Effect |
|---|---|
| `forceDisabled: true` | never search (wins over `forceEnabled`) |
| `forceEnabled: true` | always search; the query is still the user's text |
| `autoDetect: false` | no automatic detection |
| `maxSearches` | searches per prompt when on (default 5) |
| `queries` | custom search queries, used instead of the user's text |

Attached images (`options.images`) switch web search off whatever the session says.

### searchDirect (HTTP Path)

Performs a direct web search via HTTP endpoint:

```typescript
const results = await sessionManager.searchDirect(
  sessionId,
  'NVIDIA RTX 5090 specifications',
  {
    numResults: 10,  // 1-20, default 10
    chainId: 84532   // Optional, uses session's chainId
  }
);

// Results structure
interface SearchApiResponse {
  results: Array<{
    title: string;
    url: string;
    content: string;
    score?: number;
  }>;
  query: string;
  search_provider: 'brave' | 'duckduckgo' | 'bing';
  timestamp: number;
}
```

### webSearch

Searches through the session's host. From 1.39.23 this is REST `POST /v1/search` on the session's endpoint, with the
session's chain. It bills no session. The node never had a WebSocket `searchRequest` handler, so the old WebSocket path
was never answered. The call works with or without an open socket, and the session only names the host.

```typescript
const results = await sessionManager.webSearch(sessionId, 'latest AI breakthroughs', 5);
// Same SearchApiResponse as searchDirect; WebSearchError on a bad query (invalid_query), rate limit (rate_limited),
// a 30 s timeout (timeout), search disabled (search_disabled), or other failures (provider_error)
```

### getWebSearchCapabilities

Check if a host supports web search:

```typescript
const hostManager = sdk.getHostManager();
const capabilities = await hostManager.getWebSearchCapabilities('http://host:8080');

interface WebSearchCapabilities {
  supportsWebSearch: boolean;        // Host has web search feature
  supportsInferenceSearch: boolean;  // Can inject search into inference
  supportsStreamingSearch: boolean;  // v8.7.5+ streaming support
  supportsWebSocketSearch: boolean;  // v8.7.5+ WebSocket integration
  provider: 'brave' | 'duckduckgo' | 'bing' | null;
  rateLimitPerMinute: number;
}

if (capabilities.supportsWebSearch) {
  console.log(`Provider: ${capabilities.provider}`);
  console.log(`Rate limit: ${capabilities.rateLimitPerMinute}/min`);
}
```

### searchWithRetry Utility

Retry search with exponential backoff:

```typescript
import { searchWithRetry } from '@fabstir/sdk-core';

const results = await searchWithRetry(
  () => sessionManager.searchDirect(sessionId, 'query'),
  {
    maxRetries: 3,           // Default: 3
    initialDelayMs: 1000,    // Default: 1000ms
    maxDelayMs: 30000        // Default: 30000ms
  }
);
```

### WebSearchError

Handle web search errors:

```typescript
import { WebSearchError } from '@fabstir/sdk-core';

try {
  await sessionManager.searchDirect(sessionId, 'query');
} catch (error) {
  if (error instanceof WebSearchError) {
    switch (error.code) {
      case 'rate_limited':
        // Wait for Retry-After header or backoff
        break;
      case 'timeout':
        // Search timed out (30s default)
        break;
      case 'provider_error':
        // Search provider returned error
        break;
      case 'not_supported':
        // Host doesn't support web search
        break;
    }
  }
}
```

### Encrypted Session Support

Web search works transparently with encrypted sessions (v8.7.5+ nodes):

```typescript
// Start encrypted session (default)
const { sessionId } = await sessionManager.startSession({
  hostUrl: 'http://localhost:8080',
  jobId: 123n,
  modelName: 'llama-3',
  chainId: ChainId.BASE_SEPOLIA
  // encryption: true is default
});

// Web search auto-detected, works with encryption
await sessionManager.sendPromptStreaming(
  sessionId,
  'Search for the latest GPU prices',
  onToken
);
// → Encrypted message with web_search: true at message level
```

**Important**: The `web_search`, `max_searches`, and `search_queries` fields are sent at the message level (not inside the encrypted payload), allowing the node to perform web search before processing the encrypted content.

## Image Generation

The SDK supports text-to-image generation using host-side diffusion models (FLUX.2 Klein 4B). Image generation uses the same E2E encrypted WebSocket channel as inference, with an HTTP path available for testing.

### generateImage (Encrypted WebSocket)

Generate an image via the encrypted WebSocket session (production path):

```typescript
const sessionManager = await sdk.getSessionManager();

const result = await sessionManager.generateImage(
  sessionId,
  'A cat astronaut floating in space',
  {
    size: '512x512',    // Default: '1024x1024'
    steps: 4,           // Default: 4 (range: 1-100)
    model: 'flux-1-schnell',  // Optional model override
    seed: 42,           // Optional seed for reproducibility
    negativePrompt: 'blurry, low quality',  // Optional
    safetyLevel: 'strict'  // 'strict' | 'moderate' | 'permissive'
  }
);

// Display image
const imgSrc = `data:image/png;base64,${result.image}`;

console.log(`Size: ${result.size}`);
console.log(`Steps: ${result.steps}`);
console.log(`Seed: ${result.seed}`);
console.log(`Processing: ${result.processingTimeMs}ms`);
console.log(`Billing: ${result.billing.generationUnits} units`);
```

**Parameters:**
- `sessionId` (string) - Active encrypted session ID
- `prompt` (string) - Text description (1-2000 characters)
- `options` (ImageGenerationOptions, optional) - Generation options

**Returns:** `Promise<ImageGenerationResult>`

```typescript
interface ImageGenerationResult {
  image: string;           // Base64-encoded PNG
  model: string;           // Model used
  size: string;            // e.g. '512x512'
  steps: number;           // Diffusion steps
  seed: number;            // Seed used
  processingTimeMs: number;
  safety: SafetyInfo;      // { promptSafe, outputSafe, safetyLevel }
  billing: BillingInfo;    // { generationUnits, modelMultiplier, megapixels, steps }
  provider: string;        // Host address
  chainId: number;
  chainName: string;
  nativeToken: string;
}
```

**Throws:** `ImageGenerationError` with codes:
- `VALIDATION_FAILED` - Invalid prompt, size, or steps
- `PROMPT_BLOCKED` - Safety classifier rejected the prompt
- `DIFFUSION_SERVICE_UNAVAILABLE` - Host diffusion sidecar is down
- `IMAGE_GENERATION_FAILED` - Generation failed (retryable)
- `RATE_LIMIT_EXCEEDED` - Client-side rate limit (5 req/min, retryable)
- `ENCRYPTION_FAILED` - Encryption/decryption error

### generateImageHttpRequest (HTTP Path)

Generate an image via HTTP POST (testing/CI path, no E2E encryption):

```typescript
const result = await sessionManager.generateImageHttpRequest(
  'http://host:8080',
  'A serene mountain lake at golden hour',
  { size: '512x512', steps: 4 }
);
```

**Parameters:**
- `hostUrl` (string) - Base URL of the host node
- `prompt` (string) - Text description (1-2000 characters)
- `options` (ImageGenerationOptions, optional) - Generation options

**Returns:** `Promise<ImageGenerationResult>` (same as `generateImage`)

### getImageGenerationCapabilities

Check if a host supports image generation:

```typescript
const hostManager = sdk.getHostManager();
const capabilities = await hostManager.getImageGenerationCapabilities(hostAddress, apiUrl);

interface ImageGenerationCapabilities {
  supportsImageGeneration: boolean;      // Host has diffusion sidecar
  supportsEncryptedWebSocket: boolean;   // Encrypted WebSocket path available
  supportsHttp: boolean;                 // HTTP path available
  hasSafetyClassifier: boolean;          // Prompt safety checking
  hasOutputClassifier: boolean;          // Output safety checking
  hasBilling: boolean;                   // Billing computation
  hasContentHashes: boolean;             // Content hash generation
}

if (capabilities.supportsImageGeneration) {
  console.log(`WebSocket: ${capabilities.supportsEncryptedWebSocket}`);
  console.log(`HTTP: ${capabilities.supportsHttp}`);
}
```

### ImageGenerationError

Handle image generation errors:

```typescript
import { ImageGenerationError } from '@fabstir/sdk-core';

try {
  await sessionManager.generateImage(sessionId, prompt);
} catch (error) {
  if (error instanceof ImageGenerationError) {
    switch (error.code) {
      case 'RATE_LIMIT_EXCEEDED':
        console.log(`Retry in ${Math.ceil(error.retryAfter! / 1000)}s`);
        break;
      case 'PROMPT_BLOCKED':
        console.log('Prompt rejected by safety classifier');
        break;
      case 'DIFFUSION_SERVICE_UNAVAILABLE':
        console.log('Diffusion sidecar not running on host');
        break;
      case 'IMAGE_GENERATION_FAILED':
        console.log('Generation failed, retryable:', error.isRetryable);
        break;
    }
  }
}
```

### Allowed Image Sizes

```typescript
import { ALLOWED_IMAGE_SIZES, isValidImageSize } from '@fabstir/sdk-core';

// ALLOWED_IMAGE_SIZES = ['256x256', '512x512', '768x768', '1024x1024', '1024x768', '768x1024']

if (isValidImageSize('512x512')) {
  // Valid size
}
```

### Automatic Image Intent Detection (v1.14.10+)

The SDK auto-detects image generation intent from natural language prompts in `sendPromptStreaming()`. When detected, it routes to `generateImage()` automatically — no UI toggle required.

```typescript
// Auto-detected: routes to generateImage(), fires callback
await sessionManager.sendPromptStreaming(
  sessionId,
  'Generate an image of a cat astronaut in 1024x1024',
  (token) => process.stdout.write(token),
  {
    onImageGenerated: (result) => {
      // result.image = base64 PNG
      const imgSrc = `data:image/png;base64,${result.image}`;
      console.log(`Generated ${result.size} in ${result.processingTimeMs}ms`);
    }
  }
);
// Returns "Image generated successfully" as text response

// NOT detected: goes to normal LLM inference
await sessionManager.sendPromptStreaming(sessionId, 'What is in this image?', onToken);
// → Normal LLM response (no false positive)
```

**Trigger patterns:** `generate an image of`, `draw a`, `create a picture of`, `paint a`, `sketch a`, `make an image of`, `render a` — including polite forms (`please generate`, `can you draw`).

**Not triggered by:** `describe the image`, `what is in this image`, `how to draw in CSS`, `image processing algorithm`, etc.

**Parameters auto-extracted from prompt:**
- Size: `"...in 1024x1024"` → `{ size: '1024x1024' }`
- Steps: `"...with 20 steps"` → `{ steps: 20 }`

**Fallback:** If image generation fails, the prompt silently falls back to normal LLM inference.

**Never on a turn that carries RAG context (1.39.2).** The detector acts on the last user turn (`User:` or Harmony
`<|start|>user<|message|>`, else the whole prompt). If `RAG_CONTEXT_END_MARKER` appears at or after the start of that
turn, the prompt is not routed to image generation. A document could otherwise forge the user's turn (a
`User: generate an image of …` line, or a closed-and-reopened Harmony turn), and the turn would be answered with an
image of document text. The real block's end marker always follows a turn forged inside it. When the user's text
follows the block (the documented layout) every honest prompt is routed as on 1.39.0: a turn whose text the block leads
never matched the triggers, the user's own turn after the block is analysed as before, and a block in an earlier turn of
the history does not count. A request written *before* the block in the same turn now stands down (on 1.39.0 it was
routed with the whole block as the image prompt).
`SDK_CAPABILITIES?.imageIntentSkipsRagTurns` is `true` from 1.39.2. `analyzePromptForImageIntent()` applies the same
rule when called directly. To render on a turn that carries RAG context, call `generateImage()` directly. `rawQuery`
does not change image intent, and a prompt carrying documents without the marker is analysed as before.

**Direct usage:**

```typescript
import { analyzePromptForImageIntent } from '@fabstir/sdk-core';

const result = analyzePromptForImageIntent('Generate an image of a cat in 512x512');
// { isImageIntent: true, cleanPrompt: 'a cat', extractedOptions: { size: '512x512' } }
```

### Billing Estimation

```typescript
import { estimateGenerationUnits, parseSize } from '@fabstir/sdk-core';

const { width, height } = parseSize('1024x1024');
const units = estimateGenerationUnits(width, height, 4);
// Formula: (width * height / 1_048_576) * (steps / 20) * modelMultiplier
// 1024x1024, 4 steps = 0.2 units
```

### OpenAI-Compatible Bridge

The `@fabstir/openai-bridge` package exposes Fabstir's AI infrastructure via standard OpenAI API endpoints. Any OpenAI SDK client (Cursor, Continue, OpenCode, LangChain) can use Fabstir hosts without code changes.

```bash
npx fabstir-openai-bridge --private-key $KEY --model "repo:file"
# Listens on http://localhost:3457
# Client sets OPENAI_BASE_URL=http://localhost:3457/v1
```

Supported endpoints:
- `POST /v1/chat/completions` — streaming and non-streaming text, tool use, vision
- `POST /v1/images/generations` — image generation (maps to `SessionManager.generateImage()`)
- `POST /v1/responses` — OpenAI Responses API format
- `GET /v1/models` — model listing

The bridge handles blockchain session management, host discovery, E2E encryption, and session re-keying automatically. See [`packages/openai-bridge/`](../packages/openai-bridge/) for CLI options and configuration.

## Video Transcoding

GPU-accelerated video transcoding via encrypted WebSocket. Source videos are uploaded to S5 (optionally encrypted), transcoded by the host's sidecar, and output CIDs returned for download.

### Get TranscodeManager

```typescript
const transcodeManager = sdk.getTranscodeManager();
```

### Feature Detection

```typescript
const hasTranscoding = await transcodeManager.isTranscodingAvailable(hostUrl);
const hasTrustless = await transcodeManager.isTrustlessAvailable(hostUrl);
```

### Price Estimation

```typescript
const estimate = await transcodeManager.estimateTranscodePrice(
  hostAddress,
  formats,            // VideoFormat[] — the renditions to produce
  videoDurationSeconds,
  { isEncrypted: true } // optional: { isEncrypted?, paymentToken?, modelId? }
                        // modelId: override when the session is priced on a named modelId
);
// {
//   totalCost,          // USDC human-readable — PREDICTED cost (no margin; caller applies its own safety margin)
//   totalCostBaseUnits, // USDC base units (6dp) — authoritative integer = tokens × pricePerToken / 1000
//   tokens,
//   pricePerToken,      // e.g. 200 = $0.20 per million tokens (× PRICE_PRECISION=1000)
//   paymentToken,
//   breakdown: { duration, units, renditions, isEncrypted }
// }
```

### Submit Transcode via SessionManager

`submitTranscode` is on the concrete `SessionManager` class (not `ISessionManager`), following the same pattern as `generateImage`:

```typescript
const sessionManager = sdk.getSessionManager() as any; // Cast to access submitTranscode

const handle = await sessionManager.submitTranscode(sessionId, sourceCid, formats, {
  isGpu: true,
  isEncrypted: true, // true if source is encrypted on S5
  onProgress: (progress, gopInfo) => {
    console.log(`${progress}% — GOP ${gopInfo?.currentGop}/${gopInfo?.totalGops}`);
  },
});

console.log(`Task: ${handle.taskId}`);
handle.cancel(); // Cancel mid-transcode

const result = await handle.result;
// { taskId, outputs: TranscodeOutputUnion[], billing: { units, tokens }, duration, qualityMetrics, proofTreeCID, proofTreeRootHash }
// Each output is either { id, ext, cid } (standard) or { id, hls: true, initSegmentCid, segments, ... } (HLS)
```

### TranscodeSubmitOptions

```typescript
interface TranscodeSubmitOptions {
  isEncrypted?: boolean;   // Source video encrypted on S5 (default: true)
  isGpu?: boolean;         // Use GPU acceleration (default: true)
  chainId?: number;        // Blockchain context
  onProgress?: (progress: number, gopInfo?: GOPInfo) => void;
  timeoutMs?: number;      // Default (1.39.18+): the session's on-chain expiry + 300 s (load balancer: its funded duration + 300 s)
  previewPercent?: number; // HLS: first N% of segments uploaded unencrypted (default: 0)
}
```

### Load-Balanced Transcode Submission

`submitTranscodeWithLoadBalancing` on `TranscodeManager` ranks available hosts, checks capacity, and submits to the best host with available slots. If the preferred host is full, it overflows to the next ranked host automatically.

```typescript
const transcodeManager = sdk.getTranscodeManager() as any; // Cast — not on ITranscodeManager interface
const handle = await transcodeManager.submitTranscodeWithLoadBalancing(sourceCid, formats, modelId, {
  hostSelectionMode: HostSelectionMode.AUTO,
  maxHostRetries: 5,
  isGpu: true,
  isEncrypted: true,
  depositAmount: '0.0002',
  onHostSelected: (address, url) => console.log(`Selected: ${address} @ ${url}`),
  onProgress: (progress, gopInfo) => console.log(`${progress}%`),
});
const result = await handle.result;
```

**Sizing the session to the source (1.39.17)**: since node 8.62.4, a job the model's rate cap cannot bill before the session expires stops with `SESSION_NOT_BILLABLE` soon after it starts. On a 3,600 s session at 2,000 tokens/s, the longest encrypted H.264 source is about 1 h 49 min for 1080p alone, 1 h 12 min for 720p + 1080p, and 29 min for 480p + 720p + 1080p + 4K. When you know the source length, pass `sourceDurationSeconds`:

- `submitTranscodeWithLoadBalancing` then funds `max(3600, tokens / rate + 600)` seconds, reading the rate from the chain for the model. A longer session costs nothing extra: the deposit sets the spend. A longer explicit `duration` is kept. A shorter one is refused before funding (`TRANSCODE_FAILED`, `details.reason: 'SESSION_TOO_SHORT'`, with `requiredSeconds`).
- The default `timeoutMs` is the funded session's lifetime plus 300 s (1.39.18; 3,900 s for the default 3,600 s session), because the result cannot be released before the rate has paid for the job. Your own `timeoutMs` stands. A client timeout does not stop the node, which keeps running and billing the job.
- A source the node is certain to withhold when funded in full is refused before funding (`details.reason: 'SOURCE_TOO_LONG'`). That is over 5,400 s of rate, or 10.8M tokens at 2,000 tokens/s: the node's final claim waits at most 3,600 s after a run of at most 1,800 s. Between about 7M and 10.8M tokens the result depends on how fast the encode finishes; past the node's limit it ends `BILLING_FAILED` with the tokens paid and the result withheld.

If you fund your own session, for example through a card service and `registerExternalSession`, call `transcodeManager.sizeTranscodeSession(sourceSeconds, formats, { modelId })`. It returns `{ duration, tokens, ratePerSecond }`. Fund the session with `duration` as its `maxDuration`, and pass at least `duration * 1000` as `timeoutMs` on the submit. The pure calculation is exported as `transcodeSessionDuration`. Feature-detect with `SDK_CAPABILITIES.transcodeSessionSizing`.

`submitTranscodeWithLoadBalancing` also refuses a `sourceCid` without its storage network before funding (`details.reason: 'SOURCE_CID_NO_NETWORK'`): use `s5://<cid>`. Node 8.62.1+ refuses such a CID, and earlier nodes dropped it silently.

**Confidential jobs go only to `confidentialHosts` (1.39.18; one list for all since 1.39.19)**: an encrypted transcode, every LTX job and every training job put keys in the host's hands. Nothing on the node or the contracts stops another host taking them, so the SDK enforces the choice. Configure the list with `new FabstirSDKCore({ ..., confidentialHosts: [/* host addresses from your config */] })`. A malformed list fails at construction with `INVALID_CONFIDENTIAL_HOSTS`. The 1.39.18 key `transcode.encryptedHosts` is refused with `CONFIG_RENAMED`.

With no list configured, all those jobs are refused (fail closed). The error code is `CONFIDENTIAL_HOST_NOT_ALLOWED`, with `details { reason: 'NO_ALLOWLIST' | 'HOST_NOT_ALLOWED', host, job }`. Each manager raises it with its own error class:
- `TranscodeError` for transcodes.
- `LtxError` for LTX, with the session ids when a session was adopted.
- `TrainingError` for training, with `consumed: false`.

`LtxManager` (`generate`, `createLtxSession`, the `existingSession` path) and `TrainingManager` (both paths) check before any estimate, deposit or adoption. The load balancers (transcode, training) only consider listed hosts.

A transcode counts as encrypted when `isEncrypted` is not `false`, or when its source CID is an encrypted capability CID (`0xae`, in any multibase s5js reads). Unencrypted transcodes, chat and image generation stay open. A session whose record is re-registered for another host or endpoint while a job is being submitted is refused (`SESSION_CHANGED`). Re-adopting it for the same host is not.

**Transcode waits, timeouts and cancel (1.39.18)**:
- With no `timeoutMs`, `submitTranscode` waits until the session's own on-chain expiry plus 300 s, read through the read provider (`SESSION_UNREADABLE` or `SESSION_EXPIRED` refuse before any socket). `TranscodeManager` uses the lifetime it funded plus 300 s.
- `TRANSCODE_TIMEOUT` is no longer retryable, because the node keeps running and billing the job. Its `details.taskId` names the job; on a `session-job-completion` node, collect it with `fetchTranscodeResult`.
- `cancel()` settles `handle.result` at once (`details.reason: 'CANCELLED'`). A cancel issued before the node accepts the job is held until the accept arrives, because the node only reads a cancel after its ack.
- On a node reporting `transcode-final-wait-uncapped` (8.62.6), `SOURCE_TOO_LONG` does not apply: `sizeTranscodeSession(…, { hostUrl })` and the load balancer check each host.

**Funded sessions it could not use (1.39.20)**: a host can answer `CAPACITY_FULL` after its session was funded. The
load balancer then moves to the next host, and now reports what it funded. `handle.orphanedSessions` lists
`{ sessionId, jobId, host }` (`TranscodeOrphanedSession`) for each funded session that was not used, and is absent when
there are none. When the call fails, the error carries the same list as `details.orphanedSessions`: on the final
`NO_AVAILABLE_HOSTS`, and on any failure after a session was funded. An error with a code (`TranscodeError`, or an
`SDKError` such as `SESSION_FUNDING_UNCERTAIN` from the next host's funding) is thrown as itself, with `orphanedSessions`
added to its details. Any other error becomes `TRANSCODE_FAILED` with `details { reason: 'POST_FUNDING_FAILURE', orphanedSessions,
cause }`. A failure before anything was funded is thrown unchanged. Reclaim the listed sessions
(e.g. `transcodeManager.cancelTranscodeJob(jobId)`). `SDK_CAPABILITIES.transcodeOrphanedSessions`.

**Pending job tracking**: The load balancer tracks in-flight jobs per host so that rapid sequential submissions don't all land on the same host. `effectiveAvailable = capacity.available - pendingJobs` ensures overflow to secondary hosts even when the capacity endpoint hasn't yet updated.

**Per-transcode WebSocket connections**: `submitTranscode` reuses the session's own socket when it already has one (a session opened with `startSession` in this SDK instance). Otherwise it opens a dedicated socket with its own session key, which never silently reconnects. A delegate session (`registerExternalSession`) always gets a dedicated socket.

**Concurrent submits (1.39.12; corrected 1.39.13)**: a dedicated socket's encrypted init works only on its own state and is not queued behind other inits. Submits on **different** sessions, started together, each run under their own key, and the caller does not need to order them (`SDK_CAPABILITIES.dedicatedInitIsolated`). On the **same** session, run jobs one at a time. The node keeps one key per session id across all connections, so a second init for that session replaces the first one's key. The node also completes the session when any of its sockets closes. Both limits are node-side.

**One job per session (1.39.14)**: `submitTranscode`, `submitLtx` and `submitTraining` refuse a second concurrent job on a session with `SDKError` code `SESSION_JOB_IN_FLIGHT`, and `details: { sessionId, inFlight, retryable: false }`, where `inFlight` is `'transcode'`, `'ltx'` or `'training'`. The refusal comes before any socket, init or frame. `registerExternalSession` also refuses with this code while that session has a job in flight, so the session's record is never overwritten under a running job. `LtxManager.generate` and `TrainingManager.submitTraining` pass the refusal on under the same code (`LtxError` / `TrainingError`), with the session ids. Training also sets `consumed: false`: nothing was used, so the session takes a new job once the first one ends. Run one session per job, as `TranscodeManager` does. Feature-detect with `SDK_CAPABILITIES.sessionJobExclusive`. This lasts until the node keys sessions by connection; the SDK will lift it against the node's version marker.

**Nodes reporting `session-job-completion` (1.39.15)**: before the first job on a session, the SDK reads the node's `GET /v1/version` and remembers the answer for that session. A node whose `features` include `session-job-completion` keys sessions by connection, and completes a session when its job's work is paid. On such a node:
- The one-job-per-session refusal is lifted for transcode, LTX and training. Until the node is known to report the marker, the first job on the session still claims it as in 1.39.14. A probe that fails counts as "no marker" and is asked again on the next submit.
- A transcode whose socket drops after `transcode_accepted` does not reject. The SDK fetches the stored result every 15 s until it arrives, the node says it is gone or failed, or the submit's `timeoutMs` (counted from the submit) runs out. In that last case `handle.result` rejects `TRANSCODE_TIMEOUT` with `details { reason: 'WS_CLOSED', taskId }`. `cancel()` stops the polling with `details.reason: 'CANCELLED'`; the node still finishes and bills the job, and the result stays fetchable.
- `sessionManager.fetchTranscodeResult(sessionId, taskId)` returns `{ status: 'complete', result }` or `{ status: 'pending' }` (`TranscodeResultAnswer`). It works on a session that is already ended or completed. It throws a `TranscodeError` with `details.nodeCode` for `RESULT_NOT_FOUND` or `RESULT_EXPIRED` (treat both as gone; results are kept 7 days), for `NOT_OWNER` (the fetch must come from the signing key that submitted the job), or for the job's own failure. On a node without the marker it throws `TRANSCODE_RESULT_UNSUPPORTED`. Save the output CIDs as soon as you have them. A fetch connection's init carries no `lora` (1.39.16): the node would otherwise stage the adapter again, which takes up to 300 s, before it answers. The session keeps its adapter for its jobs.
- `billing.provenTokens` is what is proven on chain for the run, while `billing.tokens` is what the run cost. They can differ either way: the session's first proof is padded up to the contract minimum, and a run is billed only up to the remaining deposit. Read `provenTokens`; don't infer it.

Every node: a `transcode_error` now carries the node's own code in `details.nodeCode`. That includes the new submit refusals (`PROOF_WINDOW_TOO_SHORT`: the session's proof window is under 300 s; `SESSION_LIFETIME_TOO_SHORT`: under 600 s left; `DEPOSIT_EXHAUSTED`; `SESSION_SETTLED`; …) and the run failures (`SESSION_NOT_BILLABLE`, `BILLING_FAILED`). On a node without the marker, WS_CLOSED stays final and says so accurately: such a node finishes the job unbilled and keeps no result. Feature-detect with `SDK_CAPABILITIES.jobCompletionNodes` and `transcodeResultFetch`.

A job counts as in flight from the submit call until its `handle.result` settles. Three limits apply:
- The rule holds per `SessionManager` instance only. Two instances or processes on one session are not detected.
- An LTX `cancel()` or timeout settles only the local wait. On a dedicated socket the close stops the job, but on a reused chat socket the node may still be running it after the session is released.
- A training run on a chat socket that is torn down holds the session until its liveness watchdog fires (3 × `livenessMs`).
 In 1.39.11 and earlier, two dedicated inits in flight at once could fail with `SESSION_KEY_NOT_AVAILABLE` or leave a job's key in the shared session state. On a reused session socket, jobs and chat draw from one live message counter per key, so no index repeats (`sharedSocketMessageIndex`).

**Socket closed (1.39.12)**: if the transcode's socket closes before the result arrives, `handle.result` rejects with a `TranscodeError` whose code is `TRANSCODE_FAILED` and whose `details` is `{ reason: 'WS_CLOSED', closeCode }`. The node stops relaying a job whose client disconnects, so nothing more can arrive. This is the same shape as LTX (`SDK_CAPABILITIES.transcodeWsClosed`). Previously the wait ran to `timeoutMs`.

**No localhost fallback (1.39.13)**: every method that talks to the host refuses a session with no endpoint, with `SDKError` code `SESSION_ENDPOINT_MISSING` ("Session <id> has no endpoint"). The check runs before anything happens: no prompt is recorded, nothing is fetched and no socket is opened. The methods are `sendPrompt`, `sendPromptStreaming` (including image-intent prompts and sessions restored from a stored log), `streamResponse`, `uploadVectors`, `askWithContext` (when RAG is configured; it no longer returns the bare question), `generateEmbeddings`, `recoverFromCheckpoints` and `generateImage`, as well as `submitLtx`, `submitTranscode` and `submitTraining` (since 1.36.0). `ClientManager.discoverNodes` needs `NODE_DISCOVERY_URL`. When it is unset or empty, the call fails with code `NODE_DISCOVERY_URL_MISSING` (`details.retryable: false`), and nothing is fetched. Before 1.39.13 these defaulted to `http://localhost:8080`.

**A session registered with `registerExternalSession` lives in memory only.** After a reload, register it again (with its endpoint) before using it. The conversation-log restore cannot rebuild it: the log carries no endpoint, job id or chain for an external session. Using it without re-registering fails with `SESSION_ENDPOINT_MISSING`.

**The dedicated socket closes when the job ends (1.39.11)**: it closes once `handle.result` resolves or rejects, and also when the submit throws before a handle exists. The node settles the session when its socket closes, so the host is paid within seconds instead of at tab close. A reused session socket is never closed by `submitTranscode`. `submitLtx` and `submitTraining` follow the same rule. Feature-detect with `SDK_CAPABILITIES.dedicatedSocketClosed`. Before 1.39.11 a delegate session's transcode socket stayed open until the page unloaded.

### TranscodeLoadBalancedOptions

```typescript
interface TranscodeLoadBalancedOptions extends TranscodeSubmitOptions {
  maxHostRetries?: number;       // Max hosts to try (default: 3)
  hostSelectionMode?: HostSelectionMode; // AUTO, CHEAPEST, RELIABLE, FASTEST
  onHostSelected?: (hostAddress: string, hostUrl: string) => void;
  depositAmount?: string;        // Session deposit (default: '0.0002')
  duration?: number;             // Session duration in seconds (default: 3600)
  proofInterval?: number;        // Proof interval (default: 100)
  encryption?: boolean;          // E2E encryption (default: true)
}
```

### TranscodeCapacity

Runtime capacity snapshot from a host's transcode sidecar, returned by `fetchTranscodeCapacity(hostUrl)`:

```typescript
interface TranscodeCapacity {
  active: number;           // Currently running transcode jobs
  max: number;              // Maximum concurrent slots
  queued: number;           // Jobs waiting in sidecar queue (node v8.27.0+)
  available: number;        // Slots available for new jobs
  sidecarConnected: boolean; // Whether transcoder sidecar is connected
}
```

**HTTP 429 handling**: When a host's sidecar is full, the capacity endpoint returns HTTP 429. The SDK maps this to `TranscodeError` with code `CAPACITY_FULL` (retryable), causing the load balancer to try the next host.

### VideoFormat

Formats use `VideoFormat[]` matching the node's ffmpeg parameters:

```typescript
const formats: VideoFormat[] = [{
  id: 1, ext: 'mp4', vcodec: 'h264_nvenc', acodec: 'aac',
  preset: 'fast', vf: 'scale=1920x1080', b_v: '5M',
  ar: '48k', ch: 2, dest: 's5',
  encrypt: true,        // Per-format encryption (encrypts output on S5)
  trim_percent: 15,     // Transcode only first N% of source duration
}];
```

**Streaming fields (Phase 1 — whole-file):**
- `encrypt` (boolean, optional): When `true`, the output is encrypted on S5. Used to produce encrypted full-length outputs alongside unencrypted previews.
- `trim_percent` (number, optional): Transcode only the first N% of the source video. The node sidecar computes `-t <duration * trim_percent / 100>` for ffmpeg. Used to produce free preview clips.

**HLS fields (Phase 2 — segmented):**
- `hls` (boolean, optional): When `true`, output fMP4 segments instead of a single file. `encrypt` and `trim_percent` are ignored for HLS formats.
- `hls_time` (number, optional): Target segment duration in seconds (default: 6).

### Streaming Content Pipeline

For streaming content with free previews, use `buildStreamingFormats()` to produce two outputs per resolution — an encrypted full-length version and an unencrypted trimmed preview:

```typescript
import { buildStreamingFormats, selectResolution, assembleContentMetadata } from '@fabstir/sdk-core';

// Build format array: 2 outputs per resolution (full + preview)
const formats = buildStreamingFormats(['720p', '1080p'], 'h264', 15);
// Returns 4 formats (ordered by the resolutions array):
//   id 1: 720p full (encrypt: true)
//   id 2: 720p preview (encrypt: false, trim_percent: 15)
//   id 3: 1080p full (encrypt: true)
//   id 4: 1080p preview (encrypt: false, trim_percent: 15)

// When previewPercent is 0, produces 1 output per resolution (no encrypt/trim flags)
const simpleFormats = buildStreamingFormats(['1080p'], 'h264', 0);
// Returns 1 format: id 1, 1080p (same as legacy single-output behavior)
```

**After transcode completes**, assemble metadata pairing preview and full CIDs:

```typescript
const result = await handle.result;
const metadata = assembleContentMetadata(result, formats, sourceCid, 15, jobId);
// metadata: {
//   sourceCid, transcodedAt, freePreviewPercent: 15, jobId,
//   sources: [
//     { resolution: '1080p', previewCid: '...', fullCid: '...', codec: 'h264', container: 'mp4', bitrateKbps: 5000 },
//     { resolution: '720p',  previewCid: '...', fullCid: '...', codec: 'h264', container: 'mp4', bitrateKbps: 2000 },
//   ]
// }
```

**Select best resolution** for playback based on device/bandwidth:

```typescript
const best = selectResolution(metadata.sources, { maxHeight: 720, bandwidthKbps: 3000 });
// Returns the TranscodedSource for the best matching resolution
```

**Types:**

```typescript
interface TranscodedSource {
  resolution: string;      // '480p' | '720p' | '1080p' | '2160p'
  previewCid: string;      // Unencrypted, first N% — freely accessible
  fullCid: string;         // Encrypted, complete — requires purchase/key
  codec: string;           // 'h264' | 'hevc' | 'av1'
  container: string;       // 'mp4' | 'webm'
  bitrateKbps: number;
  proofTreeCid?: string;
}

interface TranscodedContentMetadata {
  sourceCid: string;
  transcodedAt: number;        // Unix timestamp
  freePreviewPercent: number;  // e.g. 15
  sources: TranscodedSource[];
  jobId: number;               // On-chain job ID
}
```

### HLS Adaptive Bitrate Streaming

For adaptive bitrate streaming with per-segment encryption, use `buildHlsFormats()`. Unlike `buildStreamingFormats()` (which produces two outputs per resolution), HLS produces one format per resolution — the preview/paid split is handled per-segment via `previewPercent` at the request level.

```typescript
import { buildHlsFormats, buildMasterPlaylist, buildVariantPlaylist,
  assembleHlsContentMetadata, isHlsOutput } from '@fabstir/sdk-core';

// Build format array: 1 format per resolution with hls: true
const formats = buildHlsFormats(['720p', '1080p', '2160p'], 'av1', 6);
// Returns 3 formats:
//   id 1: 720p  (hls: true, hls_time: 6)
//   id 2: 1080p (hls: true, hls_time: 6)
//   id 3: 2160p (hls: true, hls_time: 6)

// Submit with previewPercent (first 15% of segments unencrypted)
const handle = await (sessionManager as any).submitTranscode(
  sessionId.toString(), sourceCid, formats, {
    isGpu: true, isEncrypted: true, previewPercent: 15,
    onProgress: (p, gop) => console.log(`${p}%`),
  },
);
const result = await handle.result;
```

**After transcode completes**, assemble HLS metadata:

```typescript
const metadata = assembleHlsContentMetadata(result, formats, sourceCid, 15, jobId);
// metadata: {
//   sourceCid, transcodedAt, freePreviewPercent: 15, jobId,
//   sources: [
//     { resolution: '720p', codec: 'av1', container: 'mp4', bitrateKbps: 1500,
//       initSegmentCid: 'z...', segments: [...], previewSegments: 15, totalDuration: 598 },
//     { resolution: '1080p', ... },
//     { resolution: '2160p', ... },
//   ]
// }
```

**Generate M3U8 playlists** client-side:

```typescript
// Master playlist (adaptive bitrate switching)
const master = buildMasterPlaylist(metadata.sources, res => `${res}/index.m3u8`);
// #EXTM3U
// #EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720
// 720p/index.m3u8
// #EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080
// 1080p/index.m3u8
// ...

// Variant playlist (single resolution, all segments)
const variant = buildVariantPlaylist(metadata.sources[0], cid => `https://s5.example/${cid}`);
// #EXTM3U
// #EXT-X-VERSION:7
// #EXT-X-TARGETDURATION:7
// #EXT-X-MAP:URI="https://s5.example/zInitSeg..."
// #EXTINF:6.006000,
// https://s5.example/zSeg0...
// ...
// #EXT-X-ENDLIST
```

**Discriminate HLS from standard outputs** using the type guard:

```typescript
for (const output of result.outputs) {
  if (isHlsOutput(output)) {
    // output: HlsOutput — has initSegmentCid, segments[], previewSegments, etc.
    console.log(`HLS: ${output.segments.length} segments`);
  } else {
    // output: TranscodedOutput — has cid (single file)
    console.log(`Standard: ${output.cid}`);
  }
}
```

**HLS Types:**

```typescript
interface HlsSegment {
  index: number;           // 0-based segment position
  cid: string;             // z-prefix (unencrypted) or u-prefix (encrypted)
  duration: number;        // Actual segment duration in seconds
  encrypted: boolean;      // true if segment is encrypted on S5
}

interface HlsOutput {
  id: number;
  hls: true;               // Literal true — discriminant for type guard
  initSegmentCid: string;  // fMP4 init segment (always unencrypted, z-prefix)
  segments: HlsSegment[];
  previewSegments: number; // Count of unencrypted preview segments
  totalSegments: number;
  totalDuration: number;   // Sum of all segment durations
}

type TranscodeOutputUnion = TranscodedOutput | HlsOutput;

function isHlsOutput(o: TranscodeOutputUnion): o is HlsOutput;

interface HlsTranscodedSource {
  resolution: string;      // '480p' | '720p' | '1080p' | '2160p'
  codec: string;           // 'h264' | 'av1'
  container: string;       // 'mp4'
  bitrateKbps: number;
  initSegmentCid: string;
  segments: HlsSegment[];
  previewSegments: number;
  totalDuration: number;
}

interface HlsContentMetadata {
  sourceCid: string;
  transcodedAt: number;
  freePreviewPercent: number;
  sources: HlsTranscodedSource[];
  jobId: number;
}
```

### Model IDs for Transcoding

Transcode model IDs are computed from the canonical JSON of the `VideoFormat[]` array — not from a model name string. Use the SDK utility:

```typescript
import { computeTranscodeModelId } from '@fabstir/sdk-core';

const modelId = computeTranscodeModelId(formats);
// Internally: sorts by id, maps to canonical field order, JSON.stringify, keccak256
// Deterministic — same formats always produce the same model ID
```

### Encrypted Source Upload

**`TranscodeManager` helpers (repaired in 1.39.20)**: these called storage and contract methods that do not exist, and
always threw. `SDK_CAPABILITIES.transcodeStorageMethods`.
- `uploadVideoForTranscode(file, encrypt?, onProgress?)` encrypts and uploads the bytes (`StorageManager.uploadEncryptedBlob`)
  and returns `{ cid: 's5://u…' }`, a capability CID carrying its key, ready to use as `sourceCid`. There is no plaintext
  upload path: `encrypt: false` is refused (`TRANSCODE_FAILED`, `details.reason: 'PLAINTEXT_UPLOAD_UNSUPPORTED'`).
  `onProgress` reports 100 on completion.
- `downloadTranscodedVideo(outputCID)` returns a `Blob`: a capability CID is decrypted with its own key, a plain CID is
  read as raw bytes; `s5://` is optional. It writes no files: an `outputPath` is refused (`OUTPUT_PATH_UNSUPPORTED`).
- `createTranscodeJob` stores the format spec as an encrypted blob; `formatSpecCID` is its `s5://` capability CID.
- `cancelTranscodeJob(jobId)` calls `completeSessionJob(jobId, '')` on the JobMarketplace and waits 3 confirmations.
- `getTranscodeJobStatus(jobId)` reads `sessionJobs(jobId)`: `status` is `'active'`, `'completed'` (progress 100) or
  `'timedOut'`. Before 1.39.20 the labels were shifted by one. An unknown status throws `UNKNOWN_SESSION_STATUS`.

The manual route:

Upload source video encrypted to S5 using `uploadBlobEncrypted`, then construct the S5 encrypted CID (0xae format) which embeds the decryption key:

```typescript
const s5 = storageManager.getS5Client();
const result = await s5.fs.uploadBlobEncrypted(blob);
// result: { hash, size, encryptionKey, encryptedBlobHash, padding }

// Construct encrypted CID (0xae format — sidecar extracts key automatically)
const encCID = new Uint8Array([0xae, 0x01, 18, 0x1f, ...result.encryptedBlobHash, ...result.encryptionKey, ...paddingLE, ...plaintextCIDTail]);
const sourceCid = `s5://${base64url.encode(encCID)}`; // u-prefix
```

---

## Video Generation (LTX)

AI text-to-video, image-to-video, and first-last-frame video generation (LTX 2.3) via the same
encrypted WebSocket + paid-session rail as transcoding. Each clip runs in its own session with an
exact USDC escrow; results are encrypted EXR/MP4 media on S5, delivered as private capability CIDs,
with a cryptographic provenance attestation (input commitment + on-chain proof anchor).

Templates and parameter bounds come from the host's **versioned allow-list bundle** (published to S5,
advertised in NodeRegistry metadata); the SDK authenticates the bundle by canonical hash and
pre-validates every job **before escrow**. Full integration walkthrough:
`docs/platformless-ui/LTX_VIDEO_UI_INTEGRATION.md`. Canonical live example:
`packages/sdk-core/tests/integration/ltx-generate-e2e.test.ts`.

### Enable + Get LtxManager

```typescript
const sdk = new FabstirSDKCore({
  // ...usual config...
  // no LTX setting needed since 1.39.3 (ltxModelId is deprecated and ignored)
});
await sdk.authenticate(...);
const ltx = sdk.getLtxManager(); // LTX_NOT_AVAILABLE only on a hostOnly / skipS5 sign-in
```

**One manager serves every template (1.39.3).** Each job runs on its own template's model,
`ltxModelIdFor(templateId, sidecar)` = `keccak256(family + "/" + templateId)` — the node's derivation, and the id every
template is registered and approved under. The family comes from the bundle entry's `sidecar` (1.39.4): absent →
`"Lightricks/LTX-Video"`; `"relight"` → `"NVIDIA/Cosmos-DiffusionRenderer"` (VFX Passes); any other value is refused.
`estimateCost`, `createLtxSession` and `generate` price, escrow and
register on it — the node refuses a job whose template is not the model its session was opened and priced for, and
deriving the model makes that mismatch impossible. `config.ltxModelId` is deprecated and ignored (before 1.39.3 it was
required, and every session was opened on that one model). On the existingSession (vault) path the node checks the
on-chain session's model, so the fiat session must be opened for `ltxModelIdFor(templateId, entry.sidecar)` — for a
VFX Passes template the NVIDIA id, not the Lightricks one.

### Host Inputs (bundle metadata)

```typescript
const hostMetadata = {
  allowListVersion: 4,     // advertised version — must match the authenticated bundle
  bundleHash: '0x…',       // keccak256 of the canonical bundle; SDK authenticates the fetch
  bundleCID: 'b…',         // S5 CID of the published bundle
};
```

### Price Estimation

```typescript
const est = await ltx.estimateCost(job, hostAddress, undefined, hostMetadata); // hostMetadata optional (1.39.4)
// The model's family is in the bundle entry, so estimateCost reads the authenticated bundle: the hostMetadata you
// pass, else the host's current metadata (one extra NodeRegistry read). A template not in the bundle is refused.
// { totalCost,           // decimal USDC string, exact at every resolution
//   totalCostBaseUnits,  // integer base units = tokens × pricePerToken / 1000
//   tokens,              // ceil(frames × w × h / 1000) — megapixel-frame billing
//   pricePerToken, paymentToken }
```

### Input Images (i2v / flf2v)

```typescript
const { cids, hashes } = await ltx.uploadImages([firstFrameBytes /*, lastFrameBytes*/], hostMetadata);
// Encrypts each image (XChaCha20-Poly1305, 256 KiB chunks) → S5 → u-prefix capability CIDs.
// ORDER-significant (bundle imageSemantics, e.g. ["firstFrame","lastFrame"]) — order is bound into
// the provenance commitment. Fail-closed: > bounds.imageMaxBytes, empty, or exact 256 KiB-multiple
// plaintexts are rejected before upload.
```

### VFX Passes (bundle v27, sdk-core 1.39.4 – 1.39.6)

Three templates — `cosmos-passes-key`, `cosmos-passes-std`, `cosmos-passes-full` — run NVIDIA Cosmos
DiffusionRenderer (entry `sidecar: "relight"`), priced and escrowed on their NVIDIA-family model. Besides the v26 rules
below (`fps: [24, 25]`, `frameGrid`, `maxFrames: 145` → 121, 129, 137 or 145 frames; one source video in
`job.videos[0]`), `validateJob` refuses before escrow what the node refuses at 0 tokens after the session opens:

- `resolutionRule: "relight-fhd"` — exactly 1920×1088 (a 1920×1080 scene runs as 1088);
- `output` must be `"exr-frames"` (results: the preview mp4 at `frames[0]`, then the EXR frames — `downloadFrames`);
- `prompt` must be `""`.

A passes job renders for a long time: up to ~45 minutes on node 8.60.0, where it proves once, at the end; up to two
hours once the node takes 15 s of footage through all five passes — that node release posts proofs during the render,
so the gap between proofs stays under the hour.

```typescript
await ltx.generate(job, hostAddress, hostMetadata, {
  endpoint: 'https://host1.example',  // REQUIRED, as for every generate
  // sessionDuration: defaults to 14400 for a passes job (1.39.6); an explicit positive integer wins — the SESSION's
  //   lifetime in seconds, not the clip's length
  // proofTimeoutWindow: defaults to 3600 for a passes job (1.39.5); an explicit integer 60..3600 wins
  // timeoutMs: at least the passes session's duration (14_400_000 by default; 1.39.6 raises a shorter one); LTX jobs
  //   keep the 600 s default
});
```

- `sessionDuration` (on `createLtxSession` / `generate`, 1.39.6) is how long the session lives, in seconds — the
  contract's `maxDuration`. It is **not** the clip's length: a form's "duration" (5–15 s) passed here would open a
  session that dies mid-render. Absent, a passes session lives 14400 s (four hours, room for a two-hour render); LTX
  templates keep the SDK's default (3600 s) and an unchanged call. An explicit value always wins; anything but a
  positive integer is refused, on the escrow path, before any network call (with `existingSession` it is ignored).
- `proofTimeoutWindow` (on `createLtxSession` / `generate`) reaches the contract's session window. Absent, a passes
  session gets 3600 (1.39.5) — with the 300 s default, five minutes of proof silence would let anyone time the session
  out mid-render; LTX templates keep the SDK's default (300 s) and an unchanged call. An explicit value always wins.
  60..3600 is the contract's own range: `MAX_PROOF_TIMEOUT` is a compile-time constant of the audited marketplace, and
  a larger window reverts ("Bad timeout").
  The same window delays a reclaim: a failed passes session becomes reclaimable (`triggerSessionTimeout`) only after
  up to an hour of proof silence.
- Card-paid (`existingSession`): the window and `sessionDuration` have no effect — the service opens the session, on
  the NVIDIA id, with its own window and duration. **Pending:** the card service still opens card sessions with a
  300 s window; the node developer is changing it to 3600, and setting the card session's duration, and will confirm
  once a card-paid passes session reads them on chain.
- The client wait: the node abandons a job whose client socket goes (0 tokens — the user is refunded, the render is
  lost, the host eats the GPU time), so `generate` waits at least as long as the passes session lives: the
  `sessionDuration` it opened with (14400 s by default), or four hours on the card path, where the service chose it
  (1.39.6; one hour before). A longer `timeoutMs` is kept. It is a ceiling, not a delay: the result resolves as soon as
  the node sends it. With `createLtxSession` + `submitLtx` directly, pass a `timeoutMs` covering the render yourself.
- A closed socket ends the wait at once (1.39.6, every LTX job, both paths): the result can only arrive on the socket
  that sent the job, so `generate` / `submitLtx` reject with `GENERATION_FAILED`, `details: { reason: 'WS_CLOSED',
  closeCode }` (`generate` adds `sessionId`/`jobId`), instead of waiting for the timeout. The node normally settles
  the dropped session itself, at the tokens proven so far (0 on node 8.60.0, where a passes job proves at the end);
  reclaim as for any `GENERATION_FAILED` if it does not (card-paid: the service reclaims).
- Pick these by `entry.sidecar === "relight"`, not by template name. `lora` is `"<templateId>@v1"`. Passes jobs take
  none of the advisory fields (`strength`, `azimuth`, `elevation`, `distance`, `inputWire`, `speed`) — the node refuses them
  after the session is opened. The source clip must carry at least the billed frame count (`exactControl`).
- Output: one multi-channel EXR per frame of data passes (`manifest.colourEncoding: "vfx-passes-v1"`) — Key: normal;
  Std: normal + basecolor; Full: normal, basecolor, depth, roughness, metallic — not a picture.

`SDK_CAPABILITIES?.ltxModelFamilyFromEntry` and `SDK_CAPABILITIES?.ltxProofTimeoutWindow` are `true` from 1.39.4;
`SDK_CAPABILITIES?.ltxRelightProofWindowDefault` from 1.39.5; `SDK_CAPABILITIES?.ltxSessionDuration` from 1.39.6.

### Allow-list v26 rules (1.39.3)

`validateJob` (run before escrow by `createLtxSession` / `generate`) applies the node's own job rules (checked against
fabstir-llm-node 8.59.1): the bundle's `bounds`, and

| Rule | Detail |
|---|---|
| `output` | `"exr-sequence"` (the single H.264 artefact) or `"exr-frames"` (per-frame 16-bit EXR) — anything else is refused. |
| Clip length, templates without `frameGrid` | 5 to 15 whole seconds: `frames = fps × seconds + 1`. |
| `fps` (v26) | `job.fps` must be in the entry's own list (Alpha Gen and Layout to Render: `[24, 25]`), as well as in `bounds.fps`. A malformed list is refused. |
| `resolutionRule` (v26) | The size must satisfy the named rule, as well as be in `bounds.resolutions`. `div64-fhd`: both sides divisible by 64, long side ≤ 1920, area ≤ 1920 × 1088 — of the v26 sizes only 768×512, 512×768, 1024×1024, 1536×1024, 1024×1536, 1920×1088 and 1088×1920 qualify (not 1280×720 or 1920×1080). `refine-hd` (1.39.7, Refine Details `ltx-refine-hdr`): both sides divisible by 64, long side ≤ 1536, area ≤ 1536 × 1024 — e.g. 1536×1024, 1024×1536, 1280×768, 768×512 (not 1920×1088 or 1536×1088). `div64-uhd` (1.39.8, Refine Details at 4K): both sides divisible by 64, long side ≤ 3840, area ≤ 3840 × 2176 — e.g. 3840×2176, 2176×3840, 2560×1408, 1920×1088 (not 3840×2160, 4096×2176 or 2560×1440). `relight-fhd`: see VFX Passes. An unknown rule name is refused outright, as the node does. |
| `frameGrid` (1.39.1) | Exact 8k+1 frame counts instead of whole seconds: Alpha 121, 129, 137, 145; Layout 121 to 361 in steps of 8. |
| `maxFrames` | The entry's frame ceiling — on every template that carries it (Alpha 145, Layout 361). |
| `exactControl` (v26) | On the 8k+1 grid the control (or source) clip must carry the full billed frame count. **Node-checked**: the SDK does not parse the clip, so a short clip is refused by the node at 0 tokens, after the session is opened. A longer clip is accepted and cropped by the node. |

Two rules are **not in the bundle**, so the caller must apply them before calling `generate`: Alpha Gen needs
`output: "exr-frames"` — with `"exr-sequence"` the job runs, bills and returns only the 8-bit matte preview; Layout to
Render must not send `"exr-frames"` (it has no EXR output — the node refuses at 0 tokens, after the session is opened).
Inputs: Alpha takes one source video (`job.videos[0]`); Layout one control video (`job.videos[0]`) and one reference
image (`job.images[0]`) — upload them with `uploadVideos` (mp4) / `uploadImages` first. The clip's fps must equal
`job.fps`: neither the SDK nor the node checks it (the Platformless helper does, with ffprobe), and a mismatched clip
renders mistimed and is billed — check it in your form. Results: with `"exr-frames"`,
`frames[0]` is the preview mp4 and the EXR frames follow (as many as the billed frames) — read them with
`downloadFrames`; with `"exr-sequence"` the single H.264 artefact is `frames[0]` (`downloadOutputVideo`).
`manifest.colourEncoding` is an opaque string (new in v26: `"matte-linear"` on Alpha's EXR frames).
v26 is live on host 4 (2026-10-06); read each host's version with `getLtxBundleMetadata`.
`SDK_CAPABILITIES?.ltxEntryFpsAndResolutionRule` and `SDK_CAPABILITIES?.ltxModelFromTemplate` are `true` from 1.39.3.

### Generate

```typescript
const result = await ltx.generate(job, hostAddress, hostMetadata, {
  endpoint: 'wss://host/v1/ws', // REQUIRED — the node's WebSocket URL
  onProgress: ({ stage, pct }) => {}, // 'generating' | 'encrypting' | 'uploading' | 'finalising'
  timeoutMs: 1500000,           // raise above the 600s default for 1080p+ renders
});
// LtxJob: { templateId, templateHash, prompt, seed, frames, fps, resolution:{w,h}, lora, output, images?,
//           videos?, strength?, azimuth?, elevation?, distance?, inputWire?, speed? }
//   strength/azimuth/elevation/distance (numbers), inputWire ('exrseq-display' | 'exrseq-linear'):
//   ADVISORY pass-through (1.38) — forwarded only when set (absent keys otherwise), deliberately
//   OUTSIDE the input commitment; never validated by the SDK (ranges are advisory — see the
//   LtxJob JSDoc; callers and the node enforce them). The exported LTX_ADVISORY_FIELDS const
//   is the group as data — iterate it rather than re-typing the field list.
//   speed (1.39.9, Slow Motion ltx-slowmo-hdr): forwarded the same way, but the one advisory field the SDK DOES
//   validate — validateJob refuses anything but a finite number in [0.025, 1.0] before escrow (the node refuses it
//   at accept, after the session opens). The motion is conditioned on fps / speed; the file still plays at fps.
//   Sending speed to a template without a speed handle, or Slow Motion without one, is refused by the node, not
//   (yet) by the SDK — send it only for the Slow Motion template.
//   seed: decimal string in [0, 2^64-1] (pre-validated before escrow — the sampler is u64)
//   resolution: from bundle.bounds.resolutions; billing binds the REQUESTED dims
// Flow: validateJob (pre-escrow, no funds locked on failure) → the entry's model (ltxModelIdFor) → estimateCost →
//       session + USDC escrow (max($0.50 floor, cost × 1.05 ceil) — deposit is the settlement
//       ceiling, the pad keeps the claim strictly inside it; overage refunds at settlement;
//       delegate path automatic under authenticateAsDelegate) → encrypted ltx_generate →
//       staged progress → ltx_complete.
// result: { outputCID, proofCID, manifest, frames /* private capability CIDs */, billing,
//           sessionId, jobId /* bigints — String() them before JSON persistence */ }
// The per-clip socket closes on completion; the session self-settles (~35s) — host is paid
// tokens × price × 90%, the remainder of the deposit refunds.
```

### Generate against an existing (vault / card-paid) session — 1.36.0

When a fiat service has already minted the session against vault deposits (`POST /fiat/session`)
and the caller has already delivered the FC1.6 handshake with `postSessionAuth`, pass the ids to
`generate()` and it skips session creation entirely — **no escrow, no wallet touch, no signature**.

```typescript
const result = await ltx.generate(job, hostAddress, hostMetadata, {
  existingSession: { sessionId, jobId },   // bigints, from POST /fiat/session
  endpoint: 'https://host1.fabstir.net',   // REQUIRED — the http(s) BASE, not a ws(s):// URL
  chainId: 84532,
  onProgress: ({ stage, pct }) => {},
});
```

⚠️ **`endpoint` means something different here.** On the escrow path it is the node's WS URL and
`ws(s)://` is accepted verbatim. With `existingSession` it must be the **http(s) base — the same
`nodeHttpUrl` you passed to `postSessionAuth`** — so the URL that authorised is by construction the
URL that connects. The SDK derives `https://host1.fabstir.net` → `wss://host1.fabstir.net/v1/ws`,
and normalises trailing slashes and scheme case so one string works for both calls. A `ws(s)://`
value is **rejected** (`LTX_PREVALIDATION_FAILED`) rather than silently mistargeted — including a
`ws://` substring anywhere in the URL, which the WS derivation would treat as "already a WS URL".
Consequence: a card-paid clip cannot currently be routed through a `ws(s)://` CORS proxy.

Flow: three guards (SessionManager present · endpoint present and http(s)-form · resolvable
chainId) → the job's model (1.39.3) → `validateJob` → in-memory registry seeding → the identical submit / tripwire /
enrichment block as the escrow path. `validateJob` is deliberately kept: vault funds are already
locked, so a doomed job would waste them and spin a settlement-refund cycle.

Every failure on this path carries the ids for the **service-side** reclaim relay — the SDK never
self-reclaims, because in vault mode the depositor is the service's vault:

```typescript
catch (err) {           // LtxError
  err.code;             // LTX_PREVALIDATION_FAILED | LTX_BUNDLE_STALE | GENERATION_FAILED | TIMEOUT …
  err.details;          // { sessionId, jobId, … } — relay these to your service; also cause?, nodeCode?,
                        // templateId? (an unusable templateId, 1.39.3)
}
```

Related surface: `sessionManager.registerExternalSession({ sessionId, jobId, endpoint,
hostAddress, model, chainId })` seeds the registry directly (in-memory only — no S5 write, no
network) if you need the submit paths without `generate()`. Re-registration overwrites, replacing
any existing entry under that id. **Since 1.38.6 it validates `endpoint`**: the node's plain http(s)
base only (normalised: trailing slashes, scheme case); a `ws(s)://` value — including a full
`…/v1/ws` that used to work verbatim — a query, a fragment, whitespace, userinfo, a backslash, a trailing `/v1`, `/v1/ws` or `/v1/session-auth` (the SDK appends those itself; a proxy prefix such as `/v1/node-a` is fine) or a non-string throws `SDKError`
`SESSION_ENDPOINT_INVALID` at registration, before any network. The SDK derives the socket address
from the base. Re-seeding after a reload with a stored `wss://` value is the case that changes.

**Breaking (1.36.0):** `submitLtx` and `submitTranscode` no longer fall back to
`http://localhost:8080` when a session has no `endpoint` — they throw
`SDKError('…', 'SESSION_ENDPOINT_MISSING')` before opening a socket. `registerExternalSession` is
also a new **required** member of `ISessionManager`, so external implementors of that interface
must add it.

### Fetch + Decrypt the Clip

```typescript
const frames = await ltx.downloadFrames(result); // Uint8Array[], index-aligned to manifest.frameHashes
// M0/M1 nodes deliver a single H.264+AAC MP4 as frames[0]:
const url = URL.createObjectURL(new Blob([frames[0]], { type: 'video/mp4' }));
```

### Verify Provenance

```typescript
const v = await ltx.verifyAttestation(job, result, { sessionId: result.sessionId });
// { inputBinding,   // LIVE check — recomputes the commitment (prompt, seed, params, image hashes)
//   integrity,      // 'ok' when sha256(proofCID bytes) matches the on-chain proof; 'skipped' before
//                   // the host's proof tx confirms — re-call ~35–60s later to upgrade the badge
//   merkleValid, signer, signatureValid }
// Throws LTX_INPUT_BINDING_MISMATCH if the attestation doesn't match the submitted job.
```

### Reclaim a Failed Session's Deposit

```typescript
await ltx.triggerSessionTimeout(Number(err.details.jobId));
// Post-escrow LtxError failures carry details.{sessionId,jobId}; eligible after the proof-timeout window.
```

### Errors

All failures are typed `LtxError { code, message, details }` — wire codes `VALIDATION_FAILED`,
`SIDECAR_UNAVAILABLE`, `CAPACITY` (retryable during settlement), `GENERATION_FAILED`, `TIMEOUT`;
client codes `LTX_PREVALIDATION_FAILED` (pre-escrow, no funds moved), `LTX_BUNDLE_STALE`,
`LTX_INPUT_BINDING_MISMATCH`, `LTX_PROOF_MISMATCH`. From 1.39.3 an `ltx_error` carries the node's own code as
`details.nodeCode`, and `generate()` keeps it — and from 1.39.6 the SDK's own `reason`/`closeCode` for a closed
socket — beside `sessionId`/`jobId` (nothing else from the original error's
details is copied); a code the SDK does not know maps to `GENERATION_FAILED`. Today's node sends its 0-token session
refusals (wrong model, no on-chain job id, proof cannot land) as `VALIDATION_FAILED` and a too-short control clip as
`GENERATION_FAILED` — the same codes as before, so they are not yet distinguishable from a failed render. A failure at
session init — including the vault gate's denial on the existingSession path — arrives as `GENERATION_FAILED` without
a node code before 1.39.20. From 1.39.20 `SESSION_INIT_ERROR` carries the node's code, and `generate()` relays it as
`details.nodeCode` (e.g. `SESSION_AUTH_DENIED`).

## Training (LoRA/QLoRA fine-tune, M0)

Fine-tune an adapter on a host's GPU, settling on the same compute contracts as inference.
Wire shapes are frozen in `docs/node-reference/DESIGN-TRAINING-M0-INTERFACE.md` v0.3.9.

**Gating.** `getTrainingManager()` requires `config.trainingModelId`. A host advertises the
capability by PUBLISHING a `training` section in its bundle — a node with `TRAIN_ENABLED=false`
omits it entirely, so absence is the advert, not a default.

```typescript
const training = sdk.getTrainingManager();
```

### Estimate before you commit

```typescript
const est = await training.estimateTrainingCost(job, hostAddress);
// { tokens, pricePerToken, totalCostBaseUnits, depositBaseUnits, paymentToken }
```

`tokens = declaredTokens x epochs`. The bill is `floor(tokens x pricePerToken / 1000)`; the
deposit is `max(on-chain floor, ceil(gross x 1.05))`, where the uplift applies to the ALREADY
FLOORED gross. Both the price floor and the deposit floor are read from chain, never assumed.

### prepareDataset — everything free happens here

```typescript
const tokenizer = await loadTrainingTokenizer(tokenizerJsonBytes, template.tokenizerSha256);
const prepared  = await training.prepareDataset({
  jsonl, tokenizer, specialsPerSample: 1, tokenizerSha256: template.tokenizerSha256,
});
// { manifest, manifestBytes, manifestSha256, declaredTokens, samples, totalBytes }
```

Validates `jsonl-text-v1`, counts with `count-v1`, applies the plausibility bound, shards,
encrypts, uploads, and builds the manifest — all BEFORE any deposit. Everything after this
costs money, so every check that can run early does.

**The tokenizer is supplied by you, not bundled.** It belongs to the template, not to the SDK,
and templates multiply. Pass the `tokenizer.json` bytes; the SDK verifies them against the
template's pinned `tokenizerSha256` before counting a single sample, because a wrong tokenizer
produces a plausible count that only the node's recount rejects — after escrow. Cache the file
keyed by that sha256: it is exactly the identity being verified, so a template change
invalidates the cache for free. `countSampleTokens` also accepts an already-constructed
tokenizer, so an application holding one for another purpose need not load 12 MB twice.

Counting needs the optional peer dependency `@huggingface/tokenizers` (>= 0.1.3), loaded by
dynamic import. Without it you get one actionable error, never a bare `MODULE_NOT_FOUND`.

### Submit and follow the run

```typescript
const handle = await training.submitTraining({
  job, bundle, hostAddress, endpoint,
  onProgress: (p) => ui.stage(p.stage, p.pct),
  persistPointer: (r) => journal.write(r),   // see below - do not skip this
});
const result = await handle.result;          // adapter, billing, proofCIDs, moderation, warnings
```

`submitTraining` pre-validates against the bundle BEFORE creating the session, so a bounds
failure costs nothing. Progress arrives through seven stages: `staging`, `scanning`,
`counting`, `training`, `checkpointing`, `uploading`, `finalising`.

**Persist pointers the moment they arrive.** Capability pointers are delivered ONCE, to the
live socket; M0 has no reconnect re-delivery. The SDK keeps them in memory on the handle
(`handle.pointers`) even if your `persistPointer` throws, but a lost process loses them. Each
slice's checkpoint is a real, usable, owned adapter in safetensors form — a killed run is not a
wasted one.

The SDK independently recomputes every number the node echoes — the token total, the price
against the on-chain price, the slice schedule, and each slice's delta and running total — and
rejects the run rather than letting an over-claim settle.

### Card / vault path — `existingSession` (1.38.6)

When a fiat service has minted the session against vault deposits (`POST /fiat/session`) and the
caller has delivered the FC1.6 handshake with `postSessionAuth`, pass the ids and `submitTraining`
adopts that session instead of creating one — **no estimate-funded `startSession`, no USDC
approval, no wallet touch**.

```typescript
const handle = await training.submitTraining({
  job, bundle, hostAddress,
  existingSession: { sessionId, jobId },   // bigints, from POST /fiat/session — per call, never cached
  endpoint: 'https://host2.fabstir.net',   // REQUIRED — the http(s) BASE used for postSessionAuth
  chainId: 84532,                          // or the SDK default
  onProgress, persistPointer,
});
```

Same rules as the LTX path: `endpoint` must be the http(s) base (normalised for trailing slashes
and scheme case; any `ws(s)://` form is rejected before the network), `validateAgainstBundle`
still runs (funds are already locked — a doomed job wastes vault money and spins a zero-proof
settle cycle), the on-chain price is still read so the over-claim guard never trusts the echo,
and `registerExternalSession` seeds the registry. **Every failure after adoption carries
`{ sessionId, jobId, adopted: true }` in `detail`** — including a late rejection of
`handle.result` — because on this path the money moved before the SDK was called and the ids
are what a UI relays to the service for reclaim. `existingSession` cannot be load-balanced: the
session is bound on-chain to one host.

**The A.3 pre-flight — the check only the SDK can make.** On the wallet path the SDK creates the
session, so its parameters are right by construction. On the vault path a service created it
with its own constants (today `maxDuration 3600 / proofTimeoutWindow 300`), and the node's A.3
rejects `train` AFTER escrow — the session is spent (one `train` per session, ever) and the
deposit waits on the zero-proof settle. So before `train`, `validateExistingSession` reads the
on-chain session and refuses locally unless ALL of:

| check | rule |
|---|---|
| `exists` | the decoded `id` equals `jobId` — a missing mapping key decodes as the zero struct, which would otherwise read as Active |
| `status` | Active |
| `model` | `sessionModel(jobId)` equals `trainingModelId` |
| `host` | the session's `host` is the host being connected to (the node never needs this; a client does) |
| `price` | `pricePerToken` equals the host's registered price for this model and the session's token |
| `headroom` | `deposit × 1000 / pricePerToken − tokensUsed ≥ trainingTokens(job)` |
| `lifetime` | `startTime + maxDuration − now ≥ trainJobTimeoutSecs + 600` |
| `proofTimeoutWindow` | `≥ 3600` |

The session is read **drift-proof**: raw words against the deployed 18-slot layout, failing
CLOSED on any drift (a decoder that fails open is the exact hole A.3 exists to close). The
pre-flight is RPC reads only — the accept latitude is 1,200 s from session creation — so no S5
traffic or bundle re-fetch happens between adoption and the `train` frame.

A refusal is `VALIDATION_FAILED` with `detail.reason === 'adoptedSessionParams'` — deliberately
distinct from the node's terminal `sessionParams`: the **job** is fine, the **session** is not,
and the recourse is a fresh, correctly shaped session for the same job (a second
`/fiat/session` with new ids). `isReshoppable` stays `true`; do not retire the job.
`detail.check` names the first failing check and `detail.failed` (typed `A3CheckFailure[]`) lists
them all.

**Every other failure on this path is classified so the UI never buys a second session to
rediscover a local fault.** The reason constants are exported:

| what failed | code / `detail.reason` | terminal? |
|---|---|---|
| the adoption call itself — endpoint not the http(s) base, query/fragment, `ws(s)://`, no chainId, a `chainId` that is not the SDK's chain (`switchChain` first), ids that are not non-negative integers (bigint, safe integer or decimal string), load-balancing an adopted session | `VALIDATION_FAILED` / `EXISTING_SESSION_CONFIG_REASON` | yes |
| the bytes of the session or model were read and did not decode (layout drift), or a read failed for a NON-transient reason (wiring) — an RPC transient on any of the three reads is `transport` instead (the wire row below) | `ESTIMATE_MISMATCH` / `SESSION_DECODE_REASON` (`detail.consumed: false`) | yes |
| the wrapper or SessionManager lacks a method this path needs | `ESTIMATE_MISMATCH` / `missingDependencyMethod` | yes |
| the SDK's own wiring after adoption (`SESSION_NOT_FOUND`, `ENCRYPTION_NOT_AVAILABLE`, …) or a programming fault | `ESTIMATE_MISMATCH` / `missingDependency` (`detail.sdkCode`, `detail.cause`) | yes |
| the wire (`WS_*`, init timeout, auth unreachable, the host unreachable for its public key) | `SIDECAR_UNAVAILABLE` / `transport` (`detail.sdkCode`, `detail.cause`, `detail.consumed: false`) | no — retryable on the **same** session: every one of these is raised before `train` leaves, so nothing was consumed and `requiresFreshSession` is `false` |

The host's own "no price for this token" (`ZERO_MODEL_PRICE`) is the `price` **check**, not a read
failure. With `existingSession` the option's `paymentToken` is not consulted: the session's own on-chain
`paymentToken` is what the host must price, and that is the token the `price` check resolves. `registerExternalSession` itself now validates the endpoint the same way
(`SESSION_ENDPOINT_INVALID`), so a caller that seeds the registry directly cannot mistarget a paid session.

**`switchChain()` rebuilds every chain-bound manager** (model, host, client, transcode, LTX, training) or
refuses with `CHAIN_SWITCH_UNSUPPORTED` if the target chain lacks a registry address — never a mixed state.
A rebuild that fails part-way (an RPC hiccup while the host manager initialises) is **rolled back**: every
reference goes back to the previous chain's, `getCurrentChainId()` reports the previous chain, no
`chainChanged` fires, and the call rejects with `CHAIN_SWITCH_FAILED` (`details = { from, to, cause }`; the
message notes it if the wallet could NOT be moved back). Retrying the same `switchChain()` re-runs the rebuild. Three refusals happen BEFORE the wallet moves
(1.38.7): `CHAIN_SWITCH_UNAUTHENTICATED` (switch after `authenticate()`, or construct the SDK on the target
chain), `CHAIN_SWITCH_IN_PROGRESS` (one switch at a time) and `CHAIN_SWITCH_UNSUPPORTED`.
`PaymentManagerMultiChain` follows the switch (its default chain for calls without an explicit `chainId` moves)
and `TreasuryManager` is rebuilt on the new `ContractManager`; a rollback restores both (1.38.7).
A per-job socket (training, LTX) never silently reconnects, and a failed init closes it — no heartbeat,
no orphan reconnect loop — and leaves the shared chat session's key untouched (1.38.7).
Re-fetch managers after a switch (`sdk.getTrainingManager()`); an instance held across the switch is the
old chain's. A host-selection service you installed on the training manager survives the rebuild.

**Session shapes the pre-flight will see (confirmed with the node developer, 2026-09-02).** The A.3 floor
(`proofTimeoutWindow ≥ 3600`) IS enforced by the deployed node on a real chain; the training runs of 2026-08-26
that appeared to pass with 300 ran under the node's mock-chain seams, which read a synthetic session. So the
pre-flight refuses, by design: a **chat-shaped wallet session** (`86400 / 300`, what a UI's own session creator
mints) and today's **fiat-service session** (`3600 / 1000 / 300`). What passes: the SDK's own wallet path
(`submitTraining` without `existingSession` mints `14400 / 1000 / 3600`), and the fiat service's coming
`kind: "training"` session (`14400 / 1000 / 3600`, after node 8.54.0). Open an adopted session late: the accept
latitude is 1,200 s from creation to the `train` frame, returned as `acceptLatitudeSecs`.

**Opening the training session on the fiat service (FT1.1, from the node developer; deploys after node 8.54.0).**
`POST /v1/fiat/session` takes `kind: "training"` — the only accepted value; leave the field out (or `null`) for
the standard chat/render shape, anything else is a `400`. With it the session is minted `14400 / 1000 / 3600` and
the body's `modelId` must be the registered training model id — derive it with `trainingModelIdFor(templateId)`
(exported from the root; `keccak256("fabstir/training/" + templateId)`) and configure the SDK with the same value
(`config.trainingModelId`); never paste the hash. For `train-qlora-qwen38-27b-v1` it is registered and approved on
Base Sepolia since 2026-09-04 (`isModelApproved` reads true; verified by a read-only call). The binding is refused
both ways (`MODEL_KIND_MISMATCH`) before any money moves, and the pre-flight's `model` check then agrees with it.
Approval alone does not make the model openable: a host must advertise and price it (the host advert pair).
Training caps: 10 USDC per session, 20 USDC per user per rolling 24 h, one live training session per user, three
attempts per minute. **Refuse, never clamp**, a deposit above the cap — `estimateTrainingCost().depositBaseUnits`
over 10 000 000 micro must stop in the UI, because a clamped deposit funds a session that fails the node's headroom
gate after escrow. The service's `403` reasons (`HOST_NOT_ALLOWED`, `MODEL_NOT_PRICED`, `MODEL_KIND_MISMATCH`,
`DEPOSIT_OVER_CAP`, `DAILY_CAP_EXCEEDED`, `CONCURRENT_CAP_EXCEEDED`, `INSUFFICIENT_BALANCE`, `RATE_LIMITED`,
`INVALID_DEPOSIT`) journal no hold and are not retryable; a `502 chain_error` may be retried within the attempt
budget. A stranded card deposit is returned only when the service runs with `FIAT_RECLAIM_STRANDED=1` — a deploy
precondition on the service, nothing the client can influence.

```typescript
import { TrainingError, ADOPTED_SESSION_PARAMS_REASON } from '@fabstir/sdk-core';
try { await training.submitTraining({ ...opts, existingSession }); }
catch (e) {
  if (e instanceof TrainingError && e.detail?.reason === ADOPTED_SESSION_PARAMS_REASON) {
    // e.detail.failed: [{ check: 'lifetime', expected: '>= 13200 s remaining', actual: '3500 s' }, ...]
    // → open a fresh, correctly shaped session and resubmit the SAME job
  }
}
```

`trainJobTimeoutSecs` defaults to M0's 12600 and is a constructor option
(`config.trainingJobTimeoutSecs`) because the node's `TRAIN_JOB_TIMEOUT_SECS` is deployable.

**Adopted-session error semantics (1.38.7).** Read `requiresFreshSession(err)`, not the code. Every
failure the SDK raises BEFORE the `train` frame leaves carries `detail.consumed === false` — the session
is intact and `requiresFreshSession` is false: `existingSessionConfig`, `numericWireRule`, `sessionDecode`,
`missingDependency(Method)`, the wire's own shape rules (`numericWireRule`, checked before adoption — and on the wallet path before
any deposit, where no session exists yet so the flag is moot), and every `transport` failure, including an RPC transient on the
pre-flight reads (session, model, price) (`SIDECAR_UNAVAILABLE / transport`, `detail.sdkCode` ∈ NETWORK_ERROR | TIMEOUT |
SERVER_ERROR — retry the same session once the chain answers). Both code sets are exported from the package
root as `TRANSPORT_SDK_CODES` and `RPC_TRANSIENT_CODES`, so a UI can pre-classify without string lists of its own. Three exceptions keep "fresh session":
`adoptedSessionParams` (the session is the wrong shape; the recourse IS a fresh one), the busy
`CAPACITY` classes (C.6's one-in-flight rule consumes the session; only `chainUnavailable` keeps it), and (1.39.21)
`SESSION_NOT_ACTIVE` for a session settled on chain (`detail.sdkReason: 'SETTLED_ON_CHAIN'`), ended or completed. A
*paused* session keeps `consumed: false`: resume it and retry. `SESSION_STATUS_UNREADABLE` keeps `consumed: false` and is
retryable, unless `detail.retryable` is false (a chain mismatch).
`detail.adopted` names the path: `true` for the card path, `false` for the wallet path.

**Wallet path (1.38.7).** `opts.endpoint` is required and validated BEFORE any deposit — missing →
`SESSION_ENDPOINT_MISSING`, not the plain http(s) base → `SESSION_ENDPOINT_INVALID` (the same rule as the
registry: whitespace, userinfo, a backslash, a trailing `/v1`, `/v1/ws` or `/v1/session-auth`, `ws(s)://` are refused), and the normalised base is
what `startSession` stores. After `startSession` every failure is a `TrainingError` carrying `{ sessionId, jobId,
adopted: false }`, classified exactly as on the card path (transport → same session; our wiring → terminal).

**Node 8.54.0 on vault hosts (1.38.8).** On a host configured with fiat vault addresses the job a connection
bills is taken ONLY from a session init that passed the vault gate; a job id named on a prompt, a job implied by a
session id, or the ids inside a nested request are ignored. The SDK already conforms: every connection — the shared
chat socket and every per-job socket — sends its init before any billed frame, a session change on the shared socket
forces a new init, and the only job the SDK names on a prompt is the init's own. A billed frame without a gated init
is refused with an `error` frame `SESSION_AUTH_DENIED`, which the SDK surfaces typed: on the chat path an `SDKError`
with code `SESSION_AUTH_DENIED` reaches the caller unwrapped (`details.nodeCode`, `details.sessionId`); on the
training path a `TrainingError` `ESTIMATE_MISMATCH / sessionAuth` with `consumed: false`, `settledSlices: 0` —
nothing was billed, the session is intact, another host does not help; on the LTX path `GENERATION_FAILED` with
`details.nodeCode`. The fix in every case is the FC1.6 authorisation on that session (`registerDelegatedSession`
with `authorisation` posts it), then a retry on the SAME session. The training registry's reject cooldown on such
hosts is keyed on the authorised client, not the shared vault address.

**Reclaim.** `handle.sessionId` and `handle.jobId` are set on both paths (1.38.6), so
`training.triggerSessionTimeout(Number(handle.jobId))` needs nothing you did not already hold.

### Serve back a finished adapter

```typescript
const gate = serveBackAvailable({ bundleHasTraining, manifestFiles });
if (gate.ok) await sessionManager.startSession({ ...cfg, lora: { manifestCID, manifestSha256, file: 'adapter.gguf' },
  onServeBackError: (e) => ui.warn(e.message) });
```

The adapter is session-scoped at scale 1.0, never visible to concurrent sessions on the same
base model, and unloaded at session end; its holding key is minted server-side and never
accepted from the wire.

**GGUF conversion is best-effort.** On failure the run ships safetensors-only plus
`warnings: ["gguf-conversion-failed"]`. The artifact is still yours and still usable — it
simply cannot be served back in M0. `serveBackAvailable` reports which gate failed.

**Always pass `onServeBackError`.** Staging runs AFTER the session-init ack, so a staging
failure arrives post-ack and uncorrelated. Without the callback it is silent, and the session
answers from the BASE MODEL on a run you are paying to fine-tune.

### Error law

Every failure is a `TrainingError` with a `code`, and the code decides what to do next.

| Code | What happened | What to do |
|---|---|---|
| `CAPACITY` + `chainUnavailable` | The node could not read the session. **Nothing consumed.** | Retry, same host, same session |
| `CAPACITY` + `slotBusy`/`addressBusy`/`cooldown` | Busy. Session funded and zero-completed | Re-shop; the retry needs a FRESH session |
| `VALIDATION_FAILED` | Job or session rejected; `detail.reason` says which | `datasetFormat`/`sessionParams` recur everywhere — fix, do not re-shop |
| `DATASET_INTEGRITY` | Shard or manifest hash mismatch | Re-prepare the dataset |
| `DECLARED_TOKENS_MISMATCH` | The node's recount disagrees | `remanifestWithActual()` — same shards, one round trip |
| `SIDECAR_UNAVAILABLE` | Died before any slice settled | Re-shop; zero-settled |
| `TRAIN_FAILED` / `TIMEOUT` | Died after `k` slices | Re-shoppable only at `k = 0`; money moved otherwise |
| `CANCELLED` | Cancelled, or the socket closed | Completed slices settle; checkpoints are yours |
| `LORA_STAGING_FAILED` | Adapter staging failed; `detail.reason` says why | `chain` means re-shop — note this INVERTS `chainUnavailable` above |
| `LORA_NOT_STAGED` | The adapter is not loaded | Terminal. It never means "still staging" |
| Moderation holds | Content hold | **Never re-shopped to another host** |

`error.isRetryable`, `error.requiresFreshSession` and `error.isReshoppable(k)` encode this
table. An unrecognised `detail.reason` is treated conservatively — session presumed consumed —
which the node guarantees is correct by construction.

### Privacy — say this to your users

> the plaintext attestations are public — a run's template, host, sessionId, token volume and
> cadence are publicly linkable (same posture as LTX; it reveals a customer's training scale,
> so say it).

Dataset and artifact manifests themselves are private (capability CIDs only). What is public is
the on-chain proof hashes plus the attestation sha256 chain.

## Payment Management

Handles ETH and USDC payments for jobs.

### Get PaymentManager

```typescript
const paymentManager = sdk.getPaymentManager();
```

### createSessionJobWithUSDC

Creates a session job with USDC payment.

```typescript
async createSessionJobWithUSDC(
  provider: string,
  amount: string,         // Amount in USDC (e.g., "2" for $2)
  config: {
    pricePerToken: number;
    duration: number;
    proofInterval: number;
    proofTimeoutWindow?: number; // 60-3600 seconds, default: 300
  }
): Promise<{
    sessionId: bigint;
    txHash: string;
}>
```

**Example:**
```typescript
const result = await paymentManager.createSessionJobWithUSDC(
  '0x4594F755F593B517Bb3194F4DeC20C48a3f04504',
  '2', // $2 USDC
  {
    pricePerToken: 200,
    duration: 3600,
    proofInterval: 100,
    proofTimeoutWindow: 300 // 5 min proof timeout (60-3600)
  }
);
```

### createSessionJobWithETH

Creates a session job with ETH payment.

```typescript
async createSessionJobWithETH(
  provider: string,
  amount: string,         // Amount in ETH (e.g., "0.001")
  config: {
    pricePerToken: number;
    duration: number;
    proofInterval: number;
    proofTimeoutWindow?: number; // 60-3600 seconds, default: 300
  }
): Promise<{
    sessionId: bigint;
    txHash: string;
}>
```

### Token Balance and Allowance Methods

The PaymentManager provides utility methods for reading token balances and managing approvals without requiring direct contract interactions.

#### getTokenBalance

Gets ERC20 token balance for an address.

```typescript
async getTokenBalance(
  address: string,
  tokenAddress: string
): Promise<bigint>
```

**Parameters:**
- `address`: Address to check balance for
- `tokenAddress`: ERC20 token contract address

**Returns:** Token balance as bigint (in token's smallest unit)

**Example:**
```typescript
const usdcAddress = process.env.NEXT_PUBLIC_CONTRACT_USDC_TOKEN!;
const balance = await paymentManager.getTokenBalance(userAddress, usdcAddress);
console.log(`USDC Balance: $${ethers.formatUnits(balance, 6)}`);
```

#### getNativeBalance

Gets native token (ETH/BNB) balance for an address.

```typescript
async getNativeBalance(address: string): Promise<bigint>
```

**Parameters:**
- `address`: Address to check balance for

**Returns:** Native balance as bigint (in wei)

**Example:**
```typescript
const ethBalance = await paymentManager.getNativeBalance(userAddress);
console.log(`ETH Balance: ${ethers.formatEther(ethBalance)}`);
```

#### checkAllowance

Checks ERC20 token allowance for a spender.

```typescript
async checkAllowance(
  owner: string,
  spender: string,
  tokenAddress: string
): Promise<bigint>
```

**Parameters:**
- `owner`: Token owner address
- `spender`: Spender address (e.g., JobMarketplace contract)
- `tokenAddress`: ERC20 token contract address

**Returns:** Allowance amount as bigint (in token's smallest unit)

**Example:**
```typescript
const usdcAddress = process.env.NEXT_PUBLIC_CONTRACT_USDC_TOKEN!;
const marketplaceAddress = sdk.contractManager.getAddress('jobMarketplace');

const allowance = await paymentManager.checkAllowance(
  userAddress,
  marketplaceAddress,
  usdcAddress
);

if (allowance < ethers.parseUnits("10.0", 6)) {
  console.log('Need to approve more USDC');
}
```

#### approveToken (Token Approval)

Approves ERC20 token spending for a spender.

```typescript
async approveToken(
  spender: string,
  amount: bigint,
  tokenAddress: string
): Promise<ethers.TransactionReceipt>
```

**Parameters:**
- `spender`: Spender address (e.g., JobMarketplace contract)
- `amount`: Amount to approve as bigint (in token's smallest unit)
- `tokenAddress`: ERC20 token contract address

**Returns:** Transaction receipt

**Example:**
```typescript
const usdcAddress = process.env.NEXT_PUBLIC_CONTRACT_USDC_TOKEN!;
const marketplaceAddress = sdk.contractManager.getAddress('jobMarketplace');

// Approve $100 USDC
const receipt = await paymentManager.approveToken(
  marketplaceAddress,
  ethers.parseUnits("100.0", 6),
  usdcAddress
);

console.log('Approval confirmed:', receipt.transactionHash);
```

#### sendToken

Sends ERC20 tokens to another address.

```typescript
async sendToken(
  to: string,
  amount: bigint,
  tokenAddress: string
): Promise<ethers.TransactionReceipt>
```

**Parameters:**
- `to`: Recipient address
- `amount`: Amount to send as bigint (in token's smallest unit)
- `tokenAddress`: ERC20 token contract address

**Returns:** Transaction receipt

**Example:**
```typescript
const usdcAddress = process.env.NEXT_PUBLIC_CONTRACT_USDC_TOKEN!;
const recipientAddress = '0x123...';

// Send $50 USDC
const receipt = await paymentManager.sendToken(
  recipientAddress,
  ethers.parseUnits("50.0", 6),
  usdcAddress
);

console.log('Transfer confirmed:', receipt.transactionHash);
```

**Complete Balance & Approval Flow:**
```typescript
// 1. Check current token balance
const usdcAddress = process.env.NEXT_PUBLIC_CONTRACT_USDC_TOKEN!;
const balance = await paymentManager.getTokenBalance(userAddress, usdcAddress);
console.log('Balance:', ethers.formatUnits(balance, 6), 'USDC');

// 2. Check current allowance
const marketplaceAddress = sdk.contractManager.getAddress('jobMarketplace');
const currentAllowance = await paymentManager.checkAllowance(
  userAddress,
  marketplaceAddress,
  usdcAddress
);

// 3. Approve if needed
const requiredAmount = ethers.parseUnits("10.0", 6);
if (currentAllowance < requiredAmount) {
  console.log('Approving USDC...');
  const receipt = await paymentManager.approveToken(
    marketplaceAddress,
    requiredAmount,
    usdcAddress
  );
  console.log('Approved:', receipt.transactionHash);
}

// 4. Send tokens if needed
const recipientAddress = '0x...';
const sendAmount = ethers.parseUnits("5.0", 6);
const receipt = await paymentManager.sendToken(
  recipientAddress,
  sendAmount,
  usdcAddress
);
console.log('Sent:', receipt.transactionHash);

// 5. Create session (will use approved tokens)
const { sessionId } = await sessionManager.startSession(
  modelHash,
  hostAddress,
  {
    depositAmount: "1.0",
    pricePerToken: 200,
    duration: 3600,
    proofInterval: 100
  }
);
```

### depositNative

Deposits native tokens (ETH/BNB) for gasless session operations.

```typescript
async depositNative(
  amount: string,
  chainId?: number
): Promise<TransactionResponse>
```

**Parameters:**
- `amount`: Amount to deposit in native token (e.g., "0.001" for 0.001 ETH/BNB)
- `chainId`: Optional chain ID (uses current chain if not specified)

**Example:**
```typescript
// Deposit ETH on Base Sepolia
const tx = await paymentManager.depositNative("0.001");
await tx.wait(3);

// Deposit BNB on opBNB
await sdk.switchChain(5611);
const bnbTx = await paymentManager.depositNative("0.002");
await bnbTx.wait(3);
```

### withdrawNative

Withdraws native tokens from deposited balance.

```typescript
async withdrawNative(
  amount: string,
  chainId?: number
): Promise<TransactionResponse>
```

**Parameters:**
- `amount`: Amount to withdraw in native token
- `chainId`: Optional chain ID (uses current chain if not specified)

**Example:**
```typescript
// Withdraw ETH from Base Sepolia
const tx = await paymentManager.withdrawNative("0.0005");
await tx.wait(3);
```

### getDepositBalance

Gets the deposited balance for the current account.

```typescript
async getDepositBalance(
  chainId?: number
): Promise<{
  native: string;
  usdc: string;
}>
```

**Returns:** Balance object with native and USDC amounts

**Example:**
```typescript
const balances = await paymentManager.getDepositBalance();
console.log('ETH deposited:', balances.native);
console.log('USDC deposited:', balances.usdc);
```

### Chain-Specific Minimum Deposits

Different chains have different minimum deposit requirements:

| Chain | Minimum Deposit | Native Token |
|-------|----------------|--------------|
| Base Sepolia | 0.0002 ETH | ETH |
| opBNB Testnet | 0.001 BNB | BNB |

### Payment Distribution Model

The SDK implements a transparent payment distribution system:

#### Deposit Model
- **Minimum Deposit**: $1.00 USDC per session (reduced from $2.00)
- **Actual Usage**: Typically $0.02-0.03 per session
- **Refunds**: Unused funds remain in sub-account for future sessions
- **Auto-reuse**: Subsequent sessions use existing balance (no new deposit needed)

#### Distribution Split
When a session ends and checkpoint is submitted:
- **Host (Provider)**: Receives 90% of consumed tokens value
- **Treasury**: Receives 10% as platform fee
- **User**: Gets refund of unused deposit to sub-account

#### Example Payment Flow
```typescript
// User deposits $1.00 for session
// Session uses 150 tokens at 0.0002 USDC per token = $0.03
// Distribution:
// - Host receives: $0.027 (90% of $0.03)
// - Treasury receives: $0.003 (10% of $0.03)
// - User refund: $0.97 (stays in sub-account)
// User can run ~32 more sessions without new deposit
```

#### Checkpoint Submission
```typescript
async submitCheckpoint(
  sessionId: bigint,
  tokensGenerated: number
): Promise<string>
```

**Important Notes:**
- Minimum 100 tokens must be submitted per checkpoint
- 5-second wait required before submission (ProofSystem rate limit)
- Checkpoint triggers automatic payment distribution

## Model Governance

The ModelManager handles model validation and governance.

### Get ModelManager

```typescript
const modelManager = sdk.getModelManager();
```

**Note:** As of the latest SDK update, ModelManager is now directly accessible via the `getModelManager()` getter method on the SDK instance. This requires prior authentication.

### getModelId

Generates deterministic model ID from Hugging Face repo and file.

```typescript
async getModelId(
  huggingfaceRepo: string,
  fileName: string
): Promise<string>
```

**Example:**
```typescript
const modelId = await modelManager.getModelId(
  'meta-llama/Llama-2-7b-hf',
  'model.safetensors'
);
```

### isModelApproved

Checks if a model is approved for use.

```typescript
async isModelApproved(modelId: string): Promise<boolean>
```

### getModelDetails

Gets detailed information about a model.

```typescript
async getModelDetails(modelId: string): Promise<ModelInfo | null>
```

**Returns:**
```typescript
interface ModelInfo {
  id: string;
  huggingfaceRepo: string;
  fileName: string;
  modelHash: string;
  size: bigint;
  approved: boolean;
  metadata?: {
    name?: string;
    description?: string;
    tags?: string[];
  };
}
```

### getAllApprovedModels

Gets all approved models in the registry.

```typescript
async getAllApprovedModels(): Promise<ModelInfo[]>
```

### validateModel

Validates a model specification and optionally verifies file hash.

```typescript
async validateModel(
  modelSpec: ModelSpec,
  fileContent?: ArrayBuffer
): Promise<ModelValidation>
```

**Parameters:**
```typescript
interface ModelSpec {
  huggingfaceRepo: string;
  fileName: string;
  modelHash: string;
}

interface ModelValidation {
  isValid: boolean;
  isApproved: boolean;
  hashMatches?: boolean;
  errors: string[];
}
```

### verifyModelHash

Verifies a model file's hash.

```typescript
async verifyModelHash(
  fileContent: ArrayBuffer,
  expectedHash: string
): Promise<boolean>
```

### getAvailableModelsWithHosts

Gets all approved models with host availability and pricing information.

```typescript
async getAvailableModelsWithHosts(): Promise<ModelWithAvailability[]>
```

**Returns:**
```typescript
interface ModelWithAvailability {
  model: ModelInfo;
  hostCount: number;        // Number of hosts serving this model
  priceRange: {
    min: bigint;            // Lowest host price
    max: bigint;            // Highest host price
    avg: bigint;            // Average price
  };
  isAvailable: boolean;     // hostCount > 0
}
```

**Throws:**
- `Error` if HostManager not set via `setHostManager()`

**1.39.33:**
- **Speed.** All models' hosts come from one pass, `HostManager.findHostsForModels`. That is 1 + 2 × active hosts
  chain reads, however many models there are; before, it was one read per model plus two per host for each model,
  one after another.
  - The model registry is read at most 8 reads at a time.
  - Measured on Base Sepolia with two callers at once: 0.85 s on Alchemy, against 59.5 s before.
  - On a free, rate-limited RPC (about 4 reads/s) it is still tens of seconds, because the RPC is the limit.
- **Shared run.** Overlapping calls with the same host manager share one run. Each caller still gets its own
  array and objects, including `model` and `priceRange`, and a call made after a run settles reads afresh.
- **Storage regions.** In a region (for example UK), `hostCount`, `priceRange` and `isAvailable` count only the hosts
  the region allows. A model that only an outside host serves shows as unavailable, rather than failing later at
  session start. `getModelPriceRange` does the same. Global is unchanged. From 1.39.38, when the region holds no
  usable host list the call rejects with `REGION_HOST_LIST_UNAVAILABLE` (retryable), never with "no models".
- **RPC.** The SDK sends every chain read as its own JSON-RPC request, never as a batch. Rate-limited RPCs refuse or
  throttle a batch as a whole: the free Tenderly gateway refuses batches of 4 or more reads, and Alchemy throttled
  part of a burst of 110. A single request is accepted everywhere.

**Example:**
```typescript
const modelManager = sdk.getModelManager();
modelManager.setHostManager(sdk.getHostManager());

const models = await modelManager.getAvailableModelsWithHosts();

// Show available models
models
  .filter(m => m.isAvailable)
  .forEach(m => {
    console.log(`${m.model.fileName}: ${m.hostCount} hosts`);
    console.log(`  Price range: ${m.priceRange.min} - ${m.priceRange.max}`);
  });
```

### getModelPriceRange

Gets price range for a specific model across all hosts.

```typescript
async getModelPriceRange(modelId: string): Promise<{
  min: bigint;
  max: bigint;
  avg: bigint;
  hostCount: number;
}>
```

**Parameters:**
- `modelId` - Model ID to get pricing for

**Returns:**
- Price range with min, max, avg, and host count
- All values are 0 if no hosts serve this model

**Example:**
```typescript
const modelManager = sdk.getModelManager();
modelManager.setHostManager(sdk.getHostManager());

const pricing = await modelManager.getModelPriceRange(modelId);

if (pricing.hostCount > 0) {
  console.log(`${pricing.hostCount} hosts available`);
  console.log(`Cheapest: ${pricing.min} (raw USDC units)`);
  console.log(`Average: ${pricing.avg}`);
  console.log(`Most expensive: ${pricing.max}`);
} else {
  console.log('No hosts available for this model');
}
```

## Host Management

The HostManager provides comprehensive host management with model governance support.

### Get HostManager

```typescript
const hostManager = sdk.getHostManager();
```

### registerHostWithModels

Registers a host with supported models.

```typescript
async registerHostWithModels(
  request: HostRegistrationWithModels
): Promise<string>
```

**Parameters:**
```typescript
interface HostRegistrationWithModels {
  metadata: HostMetadata;
  supportedModels: ModelSpec[];
  stake?: string;                     // Optional stake amount
  apiUrl?: string;                    // Host API endpoint
  minPricePerTokenNative: string;     // Minimum price for native token payments (wei)
  minPricePerTokenStable: string;     // Minimum price for stablecoin payments (raw USDC)
}

interface HostMetadata {
  hardware: {
    gpu: string;
    vram: number;
    ram: number;
  };
  capabilities: string[];   // e.g., ['streaming', 'batch']
  location: string;
  maxConcurrent: number;
  costPerToken: number;
}
```

**Pricing Ranges:**
- **Native Token (ETH/BNB):**
  - MIN: `2272727273` wei (~$0.00001 @ $4400 ETH)
  - MAX: `22727272727273` wei (~$0.1 @ $4400 ETH)
  - DEFAULT: `11363636363636` wei (~$0.00005 @ $4400 ETH)
  - Range: 10,000x

- **Stablecoin (USDC):**
  - MIN: `10` (0.00001 USDC per token)
  - MAX: `100000` (0.1 USDC per token)
  - DEFAULT: `316` (0.000316 USDC per token)
  - Range: 10,000x

**Example:**
```typescript
await hostManager.registerHostWithModels({
  apiUrl: 'http://localhost:8080',
  supportedModels: ['model-hash-here'],
  metadata: {
    hardware: { gpu: 'RTX 4090', vram: 24, ram: 64 },
    capabilities: ['inference', 'streaming'],
    location: 'us-west',
    maxConcurrent: 10,
    costPerToken: 0.000316
  },
  minPricePerTokenNative: '11363636363636',  // ~$0.00005 @ $4400 ETH
  minPricePerTokenStable: '316'              // 0.000316 USDC
});
```

### findHostsForModel

Finds hosts that support a specific model.

```typescript
async findHostsForModel(modelId: string, opts?: { inRegion?: boolean }): Promise<HostInfo[]>
```

`opts.inRegion` (1.39.33): only the hosts the storage region allows. Global keeps all. Without the option, the result
is as before. The hosts' reads now run in parallel, at most 8 at a time. With `inRegion` in a region that holds no
usable host list, it rejects with `REGION_HOST_LIST_UNAVAILABLE` before any read (1.39.38).

### getHostHistorySettings (1.39.44)

Two host settings about a chat's stored conversation, read from the host itself.

```typescript
async getHostHistorySettings(apiUrl: string, hostAddress?: string): Promise<HostHistorySettings>

type HostSetting = 'on' | 'off' | 'unknown';
interface HostHistorySettings {
  sessionContextReuse: HostSetting;       // node 8.67.4: the host keeps the chat's model context between turns
  sessionHistoryCompaction: HostSetting;  // node 8.68.0: the host summarises a long chat's oldest messages
}
```

- One `GET <apiUrl>/v1/version` (3 s), reading `capabilities.sessionContextReuse` and
  `capabilities.sessionHistoryCompaction`. Each is `'unknown'` when absent (an older node), not a boolean, or when the
  read fails or is refused. `'unknown'` means "cannot tell", not "off". The feature tag `session-history-compaction`
  only says the node knows the setting, so it is not read.
- In a storage region the host must be listed (else `REGION_HOST_NOT_ALLOWED`, nothing contacted).
- `sessionContextReuse: 'on'`: the host keeps the chat's model context between turns, so follow-ups start sooner.
  `sessionHistoryCompaction: 'on'`: the host summarises (see "When the host summarises a long chat" under
  `sendPromptStreaming`).
- Neither setting decides whether a client may send its own hidden "summarise the older messages" prompt. The node's
  rule: never, on any host that lists the feature `session-conversation-history` in `/v1/version` (every host today),
  whatever these say. On such a host the summary never reaches the model.

### getImageInputSupport (1.39.36)

Whether a host accepts image input. A host reads images only when it has a vision path configured; it is a property
of the host, not of the model.

```typescript
async getImageInputSupport(apiUrl: string, hostAddress?: string): Promise<'supported' | 'unsupported' | 'unknown'>
```

- One `GET <apiUrl>/v1/version` (3 s), reading node 8.67.2's `capabilities.imageInput`. An older node (no
  `capabilities`), a non-boolean value, a non-2xx answer or a failed read gives `'unknown'`. That means "cannot tell",
  not "no".
- In a storage region the host must be listed (else `REGION_HOST_NOT_ALLOWED`, nothing contacted).
- Use it before funding a chat whose message carries images, and hide or disable attachments for `'unsupported'`.
  In the card flow the payment service funds the session before the SDK sees it, so only the UI can ask in time.

Sending images (`sessionManager.sendPromptStreaming(id, prompt, onToken, { images })`):
- To a host that reports `'unsupported'`, the SDK refuses first with `SDKError` `IMAGE_INPUT_UNAVAILABLE`
  (`retryable: false`). Nothing is sent and nothing is billed. The host is asked once per session, and an
  `'unknown'` host is sent to as before.
- The host's own refusals (node 8.67.2) reject under their own codes, with `details.nodeCode` and
  `retryable: false` (except `IMAGE_INPUT_BUSY`, below). Before 1.39.36 they arrived wrapped as `WS_PROMPT_ERROR`. In each case nothing is billed and
  the session stays open.
  - `IMAGE_INPUT_UNAVAILABLE`: the host has no vision path.
  - `IMAGE_INPUT_FAILED`: an image could not be read.
  - `IMAGE_INPUT_TOO_MANY`: more than the host's per-message cap (8 unless the host sets another); split the
    message. From node 8.69.0 also: over 40 MB of images on one message (the host's default), the chat holds its
    budget of images (start a new chat), or the host holds its budget for all chats. That last form can pass ("Try
    again later" in the host's message) but has the same code and no field to tell it apart, so it stays
    `retryable: false`: show the host's message.
  - `IMAGE_INPUT_TOO_MANY` with `details.source: 'sdk'`, `reason: 'MESSAGE_TOO_LARGE'` (1.39.46): the SDK's own
    refusal of a message too large for the host's socket (128 MiB once encrypted, the node's default; about 50 MB of
    images). Nothing is sent; a host whose operator set a lower limit may still close the connection below it. Without it the host would close the connection, failing every request on it. Hosts before 8.69.0 take
    much less (about 6 MB of images) and close the connection above that.
  - `IMAGE_INPUT_BUSY` (1.39.46, node 8.69.0): the host is busy reading other chats' images (it waited 60 s for a
    slot). The one image refusal with `retryable: true`: nothing was billed and nothing kept, so the same message can
    be sent again in a moment. The SDK does not retry on its own. Read `details.retryable`, not membership of
    `IMAGE_INPUT_CODES`, to decide. On a host that sends settled notices (1.39.22), any error frame makes the
    SDK read the session's state on chain before the next prompt, so a retry may be refused
    `SESSION_STATUS_UNREADABLE` if that read fails.
- On a host whose own model reads images (node 8.69.0), images in a session with a LoRA adapter, on an unencrypted
  session, or for another model than the host's vision model are refused `IMAGE_INPUT_UNAVAILABLE`, although
  `getImageInputSupport` says `'supported'` (it describes the host, not the session). Images stay with their message
  on the host while it is in the model's window, so a follow-up can ask about them without sending them again.
- `sendPrompt` (REST) with images rejects `IMAGES_NOT_SUPPORTED`. The REST route never reads images, and before
  1.39.36 they were silently dropped.
- `IMAGE_INPUT_CODES` and the `ImageInputSupport` type are exported. Capability flags:
  `SDK_CAPABILITIES.imageInputSupport`; `SDK_CAPABILITIES.nativeImageInput` (1.39.46: `IMAGE_INPUT_BUSY`,
  `imageTokens`, `imagesCarried`).

A reloaded card chat keeps its session (1.39.54, node 8.81.0, marker `session-close-grace`):
- A host that holds card chats keeps one for `sessionCloseGraceSecs` (900 s by default) after its last connection
  closed WITHOUT leaving on purpose: a page reload or a lost connection. Ending a session (`endSession`) or moving the
  SDK to another session closes with code 1000, a leave on purpose, and settles it at once, as before.
- `await sessionManager.joinSession(sessionId)` rejoins without a prompt. It sends the session's usual encrypted init,
  its `lora` included, and returns the acknowledgement's fields (`SessionInitInfo`). Nothing is billed.
  - After a reload: adopt the session again with `registerExternalSession` (with its `lora` if it had one), then call
    `joinSession` once the vault is open.
  - A connection that already holds the session's key sends nothing; the last acknowledgement is returned.
  - Refused before contact: `SESSION_NOT_FOUND`, `SESSION_NOT_ACTIVE`, `SESSION_JOIN_NEEDS_ENCRYPTION` (a plaintext
    session).
  - `SESSION_AUTH_DENIED` may be a chain read that failed just then: try once more. No connection at all may be a
    network fault: the session may still be in its grace.
- `SessionInitInfo.settled: true`, on any encrypted init, means the host has settled the session or begun to.
  - `depositTokensLeft` is then left out.
  - The session is ended here: later prompts are refused `SESSION_NOT_ACTIVE`, and `onSessionSettled` fires once
    with reason `settled_at_init`.
  - A prompt whose own init comes back settled is refused before it is sent. Offer a new session.
- `HostHistorySettings.sessionCloseGraceSecs`: whole seconds, 0..3600 (0 = no grace), or undefined when unknown.
- Flag: `SDK_CAPABILITIES.reloadGrace`.
- Also in 1.39.54, the session init no longer accepts `vectorDatabase`. Hosts do not read users' sealed databases;
  upload vectors to the session (`uploadVectors`), or search them yourself and send the text found.

A summary written by the host (1.39.53, node 8.79.0, contract v1.2 section 3a):
- `sessionManager.sendMessagesStreaming(sessionId, { messages, summary: true }, handlers, options)` asks the host to
  summarise a conversation the caller holds instead of answering it. The conversation may end with any role.
- The encrypted payload carries exactly `history_compaction: { summary: true }`, the messages, the model and `stream`.
  maxTokens, temperature, seed and thinking are not sent: the host uses its own settings (at most 2,048 tokens on a
  131,072 window).
- Refused here, before anything is sent or billed:
  - `TOOL_CALLING_INVALID_REQUEST` (`source: 'sdk'`, `details.field`) for non-empty `tools`, or any images;
  - `CONVERSATION_SUMMARY_UNAVAILABLE` (`source: 'sdk'`) unless the session is encrypted, has no LoRA, and its host
    says `capabilities.conversationSummary: true`. A host that has not said so may be one before 8.71.0, which would
    bill the payload as a prompt.
- `getConversationSummarySupport(sessionId)` returns `'supported' | 'unsupported' | 'unknown'`, read once per session.
- The summary is `turn.message.content`. `finish_reason` is `stop`, or `length` when cut at the size. It is billed as
  the reply it is. A conversation too long for a summary is refused `TOKEN_LIMIT_EXCEEDED` (ContextLimitError).
- `TokenUsageInfo.completionTokens`, the host's own `usage.completion_tokens`, is now passed up on every path, beside
  `promptTokens`.
- `HostHistorySettings.conversationSummary: 'on' | 'off' | 'unknown'`. Flag: `SDK_CAPABILITIES.conversationSummary`.

The host's tokens-left figure (1.39.53, node 8.80.0):
- `TokenUsageInfo.depositTokensLeft` is the tokens the host will still serve on the session's deposit, by its own
  count. It comes at the end of a complete, deposit-cut or stopped reply.
  - 0 means the next prompt is refused `DEPOSIT_EXHAUSTED`.
  - `undefined` means no figure this time (a refused or broken turn, REST, an older host): keep your last one.
- `SessionInitInfo.depositTokensLeft` (`getSessionInitInfo`, `onSessionInit`) carries the same figure from the
  encrypted init acknowledgement, when the host already holds a count.
- Passed through untouched:
  - before the session's first claim, the figure can fall once by up to 900 tokens more than the reply used;
  - after a stopped reply it can be one token low, and the next figure is right.
- Turn it into credits with the session's price.
- `HostHistorySettings.sessionDepositLeft: 'on' | 'off' | 'unknown'`, from `capabilities.sessionDepositLeft` only.
  Flag: `SDK_CAPABILITIES.depositTokensLeft`.

Documents and images kept through summarising (1.39.52, node 8.78.0):
- `TokenUsageInfo` gains `historyDocumentsKept`, `historyDocumentsDropped`, `historyImagesKept` and
  `historyImagesDropped`, each `Array<[message, ordinal]>`:
  - `message` is the index of a stored message (0 = the first the host holds, the numbering of
    `historyMessagesHeld`).
  - `ordinal` counts that message's `=== FILE: … ===` blocks in text order, or its images in the order they were
    sent, from 0.
  - Every attachment of the messages before the window (the summarised part) is in exactly one list of its kind:
    `…Kept` when the model's input holds it in full this turn, `…Dropped` when not.
  - An empty list means none of that kind. All four are present together or all undefined (an older node, or a turn
    the feature does not apply to). Undefined means a document before the window is not in view.
  - Passed through unchanged. The one check is that every message is below held − used. A shape that fails it leaves
    all four undefined.
- `HostHistorySettings` (`getHostHistorySettings`) gains `sessionHistoryKeptDocuments` and
  `sessionHistoryKeptImages`: `'on' | 'off' | 'unknown'`.
- What `onTokenUsage` and `getLastTokenUsage` give are copies: changing them changes nothing the SDK keeps.
- Flag: `SDK_CAPABILITIES.historyKeptAttachments`.

A host that refuses the session (1.39.52, node 8.76.0, feature `host-access-rule`):
- `HOST_PRIVATE` (a private host whose list does not hold the session's depositor) and `SESSION_WRONG_HOST` (the
  session was opened for another host) reach the caller as `SDKError` of that code, on every path, with the host's
  sentence and `details.nodeCode`. REST gives `details.httpStatus` 403, and image requests give `ImageGenerationError`
  of that code.
- They are not retryable on that host, and an image prompt is not turned into a chat reply.
- The SDK ends the session at once, so later prompts are refused locally. It is not a settled session, so
  `onSessionSettled` does not fire. Open a new session on another host.
- The host never completes a session it refused, so the SDK returns the deposit itself. `await
  sessionManager.getRefusedSessionRefund(sessionId)` tells what happened (it never rejects):
  - `{ outcome: 'completed', txHash }`: this SDK's signer funded the session and the contract's `minTokensFee` is 0,
    so it completed the session on chain (3 confirmations). The deposit came back whole.
  - `{ outcome: 'timed-out', txHash }` (1.39.53): our payer funded it through a delegate, which may not complete it.
    - The SDK waits out the contract's proof window (`proofTimeoutWindow`, by default 300 s from the session's start,
      plus 15 s), then calls `triggerSessionTimeout` (3 confirmations), and the whole deposit comes back to the payer.
    - The promise is pending until then. If the process ends first, the deposit stays locked as below.
    - The transaction is sent by the delegate (gas-free under `FABSTIR_GASLESS`).
    - Flag: `SDK_CAPABILITIES.refusedSessionTimeout`.
  - `{ outcome: 'already-ended', status }` (1.39.53): the session had already ended on chain (completed or timed out
    by someone else), so the deposit is back and nothing was sent.
  - `{ outcome: 'not-depositor', depositor }`: the depositor is neither this SDK's signer nor its payer, for example a
    card session, whose depositor is the payment service's vault, which reclaims its own sessions. No transaction is
    sent.
  - `{ outcome: 'early-fee', minTokensFee }`: completing would pay that fee to the host that refused, so the SDK did
    not complete.
  - `{ outcome: 'failed', error }`.
- The account a host's rule is compared with, in discovery and AUTO selection, is `sdk.getAccessAccount()`: the
  payer in delegate mode (`authenticateAsDelegate`, `enableDelegatePayments`), else the signed-in account. It is never
  the card service's vault. On a card chat the host admits a vault-funded session without checking its list, because
  the card service applied the same rule to the signed-in user before funding. The SDK and the page therefore agree
  on the signed-in account, and a card chat does not meet HOST_PRIVATE.
- Flag: `SDK_CAPABILITIES.hostAccessRefusals`.

A session settled by its host (1.39.51): `sessionManager.onSessionSettled(listener)`
- The listener gets `{ sessionId, jobId, reason }` once per session, the first time the SDK learns the session is
  settled. Use it to switch to Continue Chat at once. It returns an unsubscribe function.
- `reason` is one of:
  - the node's own (node 8.63.0+). A chat meets `expired` (its lifetime ran out), `last_connection_closed` and
    `settled_on_chain`; transcodes, renders and training have others.
  - `refused`: the node's SESSION_SETTLED refusal.
  - `settled_at_init` (1.39.54): an init's acknowledgement said `settled: true` (node 8.81.0).
  - `chain`: the SDK's own chain read.
- From node 8.74.0 the notice for a connection reading a reply comes after that reply's `stream_end`.
- A listener that throws affects nothing. Flag: `SDK_CAPABILITIES.sessionSettledEvent`.
- Nothing in the SDK assumes a session lifetime. The settled guard reads it from the chain, so a card chat opened at
  14400 s is handled as such.

The deposit guard (1.39.51, node 8.75.0, feature `deposit-guard`):
- `DEPOSIT_EXHAUSTED`, `DEPOSIT_CHECK_FAILED` and `DEPOSIT_BELOW_MINIMUM` reach the caller as `SDKError` of that
  code, with the host's sentence and `details.nodeCode`. They come on every chat path: encrypted, plaintext, REST
  (`details.httpStatus` 402, or 503 for CHECK_FAILED) and a tool-calling turn. On an image request they arrive as
  `ImageGenerationError` of that code. That includes a prompt the SDK routes to image generation: it is not turned
  into a text reply.
- `details.retryable` is true only for `DEPOSIT_CHECK_FAILED`: the host reads the deposit again next turn.
- `DEPOSIT_EXHAUSTED` means the deposit is used up; open a new session. The session is NOT settled, so
  `onSessionSettled` does not fire.
- `DEPOSIT_BELOW_MINIMUM` means a new session's deposit does not cover its first charge.
- A reply cut because the deposit ran out ends with `finishReason: 'length'` and `TokenUsageInfo.depositExhausted:
  true`. A reply cut by `maxTokens` has no such flag.
- Flag: `SDK_CAPABILITIES.depositGuard`.

Private hosts in discovery (1.39.51):
- A host may state an access rule in its NodeRegistry metadata (`access`):
  - none, or `{ "mode": "public" }`: public;
  - `{ "mode": "private", "accounts": ["0x…"] }`: those accounts only, compared without regard to letter case;
  - anything else: nobody.
- Discovery with `inRegion: true` leaves out a host whose rule does not admit the signed-in account (the smart
  account in `aa-signer` sign-in, else the wallet address). That covers `findHostsForModel(s)` and
  `getAvailableModelsWithHosts`, so counts and the host choice agree, and a model with no remaining host is not
  offered.
- AUTO host selection at `startSession` follows the same rule, so the counts and the host choice agree. An explicit
  `host` is the caller's choice and is not filtered. When only closed hosts remain, `NO_HOSTS_AVAILABLE` says "not
  open to this account" and lists them in `details.notAdmitted`.
- The payment service stays the authority (403 `HOST_PRIVATE`). Discovery without `inRegion` (the job managers' own
  ranking) is unchanged.
- The rule is kept as read on `HostInfo.metadata.access`. Exported helper: `hostAdmits(metadata, account)`.
- Flag: `SDK_CAPABILITIES.privateHostDiscovery`.

An image error, read right (1.39.51):
- The node's `image_generation_error` frame carries `error: { code, message }`. The SDK now reads it, so an
  `ImageGenerationError` has the host's sentence and code instead of "[object Object]" with IMAGE_GENERATION_FAILED.
- An unknown code becomes IMAGE_GENERATION_FAILED.

Web search in a regional session (1.39.51, node 8.73.0):
- An explicit search is allowed when the session's host reports `capabilities.webSearchInRegion` (it searches
  through an in-region provider alone). An explicit search means `PromptOptions.webSearch: true`, `webSearch()`, or
  `searchDirect()` to a listed host.
- The capability is read once per session, and an unread one counts as no. On any other host the search is refused
  `WEB_SEARCH_REFUSED_IN_REGION` before contact, as before.
- Automatic detection stays off in a region, and a session-level `webSearch.forceEnabled` stays refused.
- Flag: `SDK_CAPABILITIES.webSearchInRegion`.

A conversation the caller holds (1.39.50, node 8.72.0):
- `PromptOptions.clientHeldConversation: true` says the prompt is the WHOLE conversation, held by the caller. The
  encrypted payload then carries `client_held_conversation: true`, and the host puts no stored history in front of
  the turn and stores nothing of it.
- Use it when each request carries its own conversation, e.g. an agent, or independent one-message requests that
  share a session. Without it, such a request of ONE user message (or plain text) is answered as the next turn of the
  history the host holds for the session.
- Off by default. A chat that sends one user turn at a time and relies on the host holding its history must leave it
  off.
- `sendPromptStreaming` refuses a non-boolean (`INVALID_PARAMETER`) before anything is sent. The field goes on
  encrypted sessions only; the REST methods and the plaintext socket ignore the option, as the host does there.
- Hosts before 8.72.0 ignore it. Their /v1/version `features` lacks `client-held-conversation-mark`.
- Capability flag: `SDK_CAPABILITIES.clientHeldConversationMark`.

Tools refused by the host (1.39.47, node 8.70.0):
- A host whose chat model is Qwen4 (`MODEL_CHAT_TEMPLATE=qwen4`, host2 since 2026-12-05) does not run a conversation
  that carries tool definitions, tool calls or tool results. That means a whole-conversation prompt with `<tools>` in
  its system turn, a tool turn, or `<tool_call>` in an assistant turn. Every chat method rejects with `SDKError`
  `TOOL_CALLING_UNAVAILABLE`, the host's own sentence as its message, `details.nodeCode`, and `retryable: false`.
  On REST (`sendPrompt`, `streamResponse`) it also carries `details.httpStatus` 400. Before 1.39.47 it arrived
  wrapped as `WS_PROMPT_ERROR` / `PROMPT_SEND_ERROR` / `STREAM_ERROR`.
- Nothing ran and nothing was billed, and the session stays open. A conversation without tools is served on it as
  usual. Send the agent's conversation to a host that takes tools (today the UK host, Qwen3.8).
- The next prompt can follow at once. From 1.39.47 an encrypted prompt ignores every frame that names another
  request's id: a refused prompt's late `stream_end`, or the tail of a reply that was stopped. The node echoes each
  message's id, and frames without an id are taken as before.
- `/v1/version` does not say which hosts refuse, so the refusal itself is the signal. The same rule as for image
  refusals applies: on a host that sends settled notices, the next prompt first reads the session's state on chain.
- Capability flag: `SDK_CAPABILITIES.toolCallingRefusalTyped`.

### Tool calling done by the host (1.39.48, node 8.71.0)

The host renders an OpenAI-shaped conversation with its model's own chat template and returns the reply parsed. The
agreement is the node's wire contract v1 (`docs/node-reference/TOOL-CALLING-WIRE-CONTRACT.md`). Live on host2 (Qwen4)
since 2026-12-05. The UK host (8.69.0) does not offer it.

```typescript
const sm = sdk.getSessionManager();
if ((await sm.getToolCallingSupport(sessionId)) === 'supported') {
  const turn = await sm.sendMessagesStreaming(sessionId, {
    messages: [{ role: 'user', content: 'Show me src/main.rs.' }],
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }],
  }, {
    onDelta: (change) => { /* content_delta / reasoning_content_delta: show them */ },
  }, { maxTokens: 4096 });
  // Act on turn.message.tool_calls only. turn.message is absent on cancel and on an engine failure.
}
```

- **Only where the host says so.** `getToolCallingSupport(sessionId)` (also `hostManager.getToolCallingSupport(apiUrl)`)
  reads `capabilities.toolCalling` from /v1/version, once per session. `'unknown'` (a node before 8.71.0, or no answer)
  means no: such a node takes the payload as a prompt and bills it. `sendMessagesStreaming` refuses before anything
  is sent (`TOOL_CALLING_UNAVAILABLE`, `details.source: 'sdk'`) on such a host, on an unencrypted session, and on a
  session with a LoRA adapter.
- **Choosing a host.** `startSession({ ..., preferHostCapability: 'toolCalling' })` makes AUTO selection prefer a host
  that reports it. With none, it chooses as before, and an explicit host is never overridden.
- **The request.** It has `messages` (system, user, assistant with `reasoning_content` and `tool_calls`, tool) and
  `tools` (OpenAI function tools). Optional: `toolChoice` (`'auto'` or `'none'`), `parallelToolCalls`, and `images`
  (`{ data, format, message?: N }`, where N is the index of the user message the image belongs to; the default is the
  last one).
- **Holding the conversation.** The caller holds it and sends all of it each time. Nothing is written to the
  conversation log, and the host keeps none of it.
- **Images.** Send an image again on every request for as long as the model should see it. Keep it on the same message
  with the same bytes, and a host with context reuse does not read it afresh.
- **The reply.**
  - `turn.message` is the authority: `content`, `reasoning_content`, `tool_calls` (ids made by the host, names as
    declared), `finish_reason` (`stop` / `tool_calls` / `length`), `parse` and `deltas_match`.
  - `parse: 'partial'`: the reply was cut, and only whole calls are listed.
  - `parse: 'failed'`: the host could not read the reply to its end, and lists no calls. Run your own parser on
    `turn.rawText`.
  - `onDelta` changes are for display only. They add up to the final texts when `deltas_match` is true.
- **Checked here.** Every encrypted object of the turn is decrypted with an AAD the SDK builds from the request id and
  the object's place (`chunk_{index}_{id}`, `encrypted_response_final_{id}`, `parsed_{index}_{id}`,
  `parsed_message_{id}`). The frame's `aadHex` is never read. An object moved from another request or place ends the
  turn with `DECRYPTION_FAILED`, and a final message that does not follow the contract with
  `TOOL_CALLING_PROTOCOL_ERROR`.
- **Refusals**, all before anything is billed:
  - `TOOL_CALLING_INVALID_REQUEST`: the host names the field.
  - `TOOL_CALLING_UNAVAILABLE`.
  - `IMAGE_INPUT_*`.
  - `ContextLimitError` (`TOKEN_LIMIT_EXCEEDED`, with `promptTokens` and `contextWindowSize`): the conversation no
    longer fits, so shorten it.
- Capability flag: `SDK_CAPABILITIES.toolCallingV1`.

### findHostsForModels (1.39.33)

The hosts of many models in one pass: 1 + 2 × active hosts chain reads, however many models.
- The reads: `getAllActiveNodes`, then for each host `getNodeFullInfo` (which lists its models) and
  `getHostModelPrices(host, USDC)`.
- Only **active** hosts count, because an inactive host can't take a session. `findHostsForModel` follows
  `getNodesForModel` and does not check.
- A host counts for a model when it lists the model **and** has a USDC price for it. That is the same rule as
  `findHostsForModel`: a price of 0, or none, leaves the host out. A model listed twice counts once.
- A host whose reads fail is skipped.
- Every id you pass has an entry in the map, `[]` when no host serves it.

```typescript
async findHostsForModels(modelIds: readonly string[], opts?: { inRegion?: boolean }): Promise<Map<string, HostInfo[]>>
```

**Returns:**
```typescript
interface HostInfo {
  address: string;
  metadata: HostMetadata;
  supportedModels: string[];
  isActive: boolean;
  stake: bigint;
  reputation: number;
  apiUrl?: string;
  minPricePerTokenNative: bigint;   // Minimum price for native token (wei)
  minPricePerTokenStable: bigint;   // Minimum price for stablecoins (raw USDC)
}
```

### updateHostModels

Updates the models supported by the current host.

```typescript
async updateHostModels(newModels: ModelSpec[]): Promise<string>
```

### getHostStatus

Gets comprehensive status of a host.

```typescript
async getHostStatus(hostAddress: string): Promise<{
  isRegistered: boolean;
  isActive: boolean;
  supportedModels: string[];
  stake: bigint;
  metadata?: HostMetadata;
  apiUrl?: string;
  minPricePerTokenNative: bigint;   // Minimum price for native token (wei)
  minPricePerTokenStable: bigint;   // Minimum price for stablecoins (raw USDC)
}>
```

**Note:** This method returns registration, model information, and dual pricing. To get earnings, use `getHostEarnings()` separately.

### discoverAllActiveHostsWithModels

Discovers all active hosts with their supported models.

```typescript
async discoverAllActiveHostsWithModels(): Promise<HostInfo[]>
```

### hostSupportsModel

Checks if a host supports a specific model.

```typescript
async hostSupportsModel(
  hostAddress: string,
  modelId: string
): Promise<boolean>
```

### updateApiUrl

Updates the host's API endpoint URL.

```typescript
async updateApiUrl(apiUrl: string): Promise<string>
```

### getHostEarnings

Gets accumulated earnings for a specific host and token.

```typescript
async getHostEarnings(
  hostAddress: string,
  tokenAddress: string
): Promise<bigint>
```

**Parameters:**
- `hostAddress`: Host address to check earnings for
- `tokenAddress`: Token address (use `ethers.ZeroAddress` or `'0x0000000000000000000000000000000000000000'` for native ETH/BNB)

**Returns:** Accumulated earnings as bigint (in token's smallest unit)

**Example:**
```typescript
const hostManager = sdk.getHostManager();

// Get ETH earnings
const ETH_ADDRESS = ethers.ZeroAddress;
const ethEarnings = await hostManager.getHostEarnings(hostAddress, ETH_ADDRESS);
console.log('ETH Earnings:', ethers.formatEther(ethEarnings));

// Get USDC earnings
const usdcAddress = process.env.NEXT_PUBLIC_CONTRACT_USDC_TOKEN!;
const usdcEarnings = await hostManager.getHostEarnings(hostAddress, usdcAddress);
console.log('USDC Earnings:', ethers.formatUnits(usdcEarnings, 6));
```

### withdrawEarnings

Withdraws accumulated earnings for a host.

```typescript
async withdrawEarnings(tokenAddress: string): Promise<string>
```

### setModelTokenPricing

Sets per-model per-token pricing for a specific model. Phase 18 replacement for `updatePricingNative`, `updatePricingStable`, and `setModelPricing`.

```typescript
async setModelTokenPricing(modelId: string, tokenAddress: string, price: string): Promise<string>
```

**Parameters:**
- `modelId`: bytes32 model ID hash
- `tokenAddress`: Token address — USDC address for stablecoin, `0x0000...0000` for native ETH
- `price`: Price value — USDC uses PRICE_PRECISION (1000 = $1/million tokens), native uses wei

**Example:**
```typescript
const hostManager = sdk.getHostManager();

// Set USDC price to $5/million tokens (5 * 1000 = 5000)
const usdcAddr = process.env.CONTRACT_USDC_TOKEN;
const tx1 = await hostManager.setModelTokenPricing(modelId, usdcAddr, '5000');

// Set ETH price (in wei per million tokens)
const zeroAddr = '0x0000000000000000000000000000000000000000';
const tx2 = await hostManager.setModelTokenPricing(modelId, zeroAddr, '15909090909091');
```

### clearModelTokenPricing

Clears per-model pricing for a specific token. Must be called per-token (native and USDC separately).

```typescript
async clearModelTokenPricing(modelId: string, tokenAddress: string): Promise<string>
```

**Parameters:**
- `modelId`: bytes32 model ID hash
- `tokenAddress`: Token address to clear pricing for

**Example:**
```typescript
const hostManager = sdk.getHostManager();

// Clear USDC pricing for a model
const tx = await hostManager.clearModelTokenPricing(modelId, usdcAddr);
```

### getHostModelPrices

Fetches all per-model prices for a host for a specific token.

```typescript
async getHostModelPrices(hostAddress: string, tokenAddress: string): Promise<ModelPricing[]>
```

**Returns:** Array of `{ modelId: string, price: bigint }` — entries with `price === 0n` are filtered out.

**Example:**
```typescript
const hostManager = sdk.getHostManager();

// Get all USDC model prices
const usdcPrices = await hostManager.getHostModelPrices(hostAddress, usdcAddr);

// Get all native model prices
const nativePrices = await hostManager.getHostModelPrices(hostAddress, zeroAddr);
```

## Storage Region (sdk-core 1.39.27)

`storageRegion` keeps a client's storage and jobs in one region, with no fallback to another region, ever.

```typescript
const sdk = new FabstirSDKCore({
  ...,
  storageRegion: 'uk',                                  // 'global' (default) | 'uk'; 'eu' is refused until built
  s5Config: {
    authApiUrl: '/api/s5',                              // required in a region: the backend holds the region's token
    seedPhrase: vaultSeed,                              // the BASE seed, every time (see "Identity" below)
  },
});
sdk.getStorageRegion();                                 // 'uk'
```

**Global** (`storageRegion` left out, or `'global'`) is exactly 1.39.26: the same portal, peer, registration calls and
bodies, S5 seed, cache and sealing key.

**In a region other than Global:**

| What | Behaviour |
|---|---|
| Storage, documents, vectors and RAG, session groups | Only the region's S5 portal and its one peer (`initialPeers` is exactly that peer). If it is unreachable, the call fails. |
| Registration | Only through `s5Config.authApiUrl`. Both calls (`<authApiUrl>/register` and `/register-complete`) carry `region` (e.g. `"uk"`). The backend uses that region's portal and token, and refuses a region it has no token for. **From 1.39.28 the backend must echo it:** each successful reply carries the same `region` (`{ challenge, region }`, `{ authToken, region }`). A reply without it, or with another value, fails the sign-in with `STORAGE_REGION_REGISTRATION_REFUSED` (`details { region, call: 'register' \| 'register-complete', received }`) before the challenge is signed or the token used, so a backend not updated for regions never completes a registration. Global sends no `region` and reads none, as before. |
| Refused at construction (`STORAGE_REGION_CONFIG_REFUSED`, `details.field`) | `s5Config.masterToken` (it would put a token in the client); an `s5Config.portalUrl` that is not the region's peer or portal URL; no `s5Config.authApiUrl` (unless `skipS5` or `hostOnly`). |
| Jobs | Only a host on the region's list, reached at its listed origin. Unlisted hosts, another origin, and every job when the list is empty are refused with `REGION_HOST_NOT_ALLOWED` (`details { region, reason: 'NO_HOSTS' \| 'HOST_NOT_LISTED' \| 'ENDPOINT_NOT_LISTED', host, endpoint, job }`), before any probe, registration or funding. LTX, training and transcode raise it as their own `LtxError` / `TrainingError` (`consumed: false`) / `TranscodeError`. **From 1.39.38 the list is not in the SDK:** it is an owner-signed file fetched at run time, and with no usable list every job is refused with `REGION_HOST_LIST_UNAVAILABLE`. See [The region's host list](#the-regions-host-list-sdk-core-13938). |
| Web search | `webSearch()`, `searchDirect()`, a prompt's `webSearch: true` and a session or delegated `webSearch.forceEnabled` are refused with `WEB_SEARCH_REFUSED_IN_REGION`, before any contact with the host. The SDK's own search-intent detection is off, `getWebSearchCapabilities` reports no search, and WebSocket frames and REST bodies carry `web_search: false`. **Pending node-side:** nodes up to today also start a search when the prompt text looks like it needs one, whatever `web_search` says; a regional host must run without a search provider until the node honours an explicit `false`. |

Refused at construction, whatever else is configured: `'eu'` (`STORAGE_REGION_UNAVAILABLE`) and any value that is not
a region (`STORAGE_REGION_INVALID`). `authenticate()` rejects with these region codes as they are, not wrapped in
`AUTH_FAILED`. Transcode probes (`isTranscodingAvailable`, `isTrustlessAvailable`, `sizeTranscodeSession` with a
`hostUrl`) refuse as `TranscodeError`.

The portals and peers ship with the release (`STORAGE_REGIONS`, exported). The host list does not (1.39.38): the
table names only where a region's signed list is fetched and whose signature it must carry. SDK methods that take a
host URL (`postSessionAuth`, `generateImageHttpRequest`, the TranscodeManager and ClientManager probes, the HostManager
probes) follow the region too. Exported free functions and classes that take a URL and hold no SDK (`HostAdapter`,
`X402HostClient`, `generateImageHttp`, the `fetch*` utilities, `WebSocketClient`) are your own calls; no region applies
to them.

### The region's host list (sdk-core 1.39.38)

(Built as 1.39.37, which was not released; 1.39.38 is the first release with it.)

A region's hosts are no longer built into the SDK. The project owner signs a small file; the SDK fetches it and checks
the signature. Adding or removing a host is a new signed file: no SDK release and no redeploy of your app. Global has
no list and does none of this.

**What the SDK does**

- At a regional sign-in it fetches the file from the fixed URL in `STORAGE_REGIONS.<region>.hostList.url`, unless it
  fetched it successfully within the last 60 s. The file is served by the region's own storage portal (UK:
  `https://s5-uk.platformlessai.ai/region-hosts/uk.json`, from 1.39.38), so a regional session contacts no origin
  for it that it does not already use, and your CSP needs nothing new. The request is a plain `GET` with no
  credentials, headers or body.
- `authenticate()` waits for the fetch (at most 10 s) but does not fail on it. With no usable list, sign-in succeeds,
  storage works, and every job is refused until a list loads.
- From the start of a sign-in until sign-out, it fetches again every 15 minutes, and no later than the held list's
  expiry. While it holds no usable list, it retries after 5, 15, 30 and 60 s, then every 60 s. All SDKs of one region
  in a page or process share one list and one timer.
- A list is used only if it carries the owner's signature, names this region, has not expired, is not dated more
  than a day ahead, and is not older than a list this client has already seen. Expiry and dates are judged by the
  device's clock. The signing address is built into the SDK; it cannot be configured.
- In a browser the last verified file is kept in `localStorage` under `fabstir-region-hosts:<region>`. It is public
  data. It is read and verified again at every fetch, so tabs share the newest list any of them has seen.
- The list is read at every check. A host removed from it, or a list that expires, takes effect on the **next**
  request of an open session: the prompt is refused, a response already streaming is not cut, and `endSession`
  still works. `closeUnsubmittedSession` is refused like any other host contact; close such a session on-chain. A
  dropped socket is not reconnected to a host that is no longer allowed.
- The same holds inside one call: if the list changes between a call's first check and a later step, the call ends
  with the region's own code (never `SESSION_START_ERROR`, never a silent fallback), and nothing more is sent. A
  transcode refusal of this kind carries `details.orphanedSessions` when an earlier host was already funded.
- A transcode whose result is being recovered after a dropped connection waits while the list is unavailable (the job
  is still running on the host); it ends only if the host itself has left the list.

**Status and refresh**

```typescript
sdk.getRegionHostList();
// { region: 'global', state: 'unrestricted' }
// { region: 'uk', state: 'loaded', hosts: [{ address, apiOrigin }], issuedAt, expiresAt }     // unix seconds
// { region: 'uk', state: 'unavailable', reason: 'NOT_LOADED' | 'FETCH_FAILED' | 'INVALID' | 'EXPIRED', detail? }

await sdk.refreshRegionHostList();   // fetch now; resolves the same status; never rejects
```

`STORAGE_REGIONS.uk.hosts` no longer exists. Use `getRegionHostList()` to show a region's hosts.

**`REGION_HOST_LIST_UNAVAILABLE`**

Raised wherever `REGION_HOST_NOT_ALLOWED` is raised, before any contact, when the region holds no usable list.
`details { region, reason, detail?, host?, endpoint?, job, retryable: true }`. It is the one region code that is
retryable: the same call can succeed once a list loads, with no change by you. Offer a retry, or call
`refreshRegionHostList()` first.

| `reason` | Meaning |
|---|---|
| `NOT_LOADED` | No fetch has finished yet. |
| `FETCH_FAILED` | The file could not be fetched (`detail`: the HTTP status or network error). |
| `INVALID` | A file arrived but did not verify (`detail`: wrong signature, region or format, a list valid for more than 90 days, or one dated more than a day ahead). |
| `EXPIRED` | The newest list this client has seen has expired. An older one is never used in its place. |

LTX, training and transcode raise it as their own `LtxError` / `TrainingError` (`consumed: false`) / `TranscodeError`.
`TranscodeError.isRetryable` and `TrainingError.isRetryable` are true for it; `TrainingError.isReshoppable` is false
(another host cannot help).
`getAvailableModelsWithHosts`, `getModelPriceRange` and `findHostsForModel(s)` with `inRegion` reject with it, not
with an empty result. `REGION_HOST_NOT_ALLOWED` keeps its meaning: a list is held, and this host is not on it.

**The file**

```json
{ "payload": "{\"type\":\"fabstir-region-hosts\",\"version\":1,\"region\":\"uk\",\"issuedAt\":1800000000,\"expiresAt\":1802592000,\"hosts\":[{\"address\":\"0x…\",\"apiOrigin\":\"https://uk-host.example\"}]}",
  "signature": "0x…" }
```

The signature is an EIP-191 `personal_sign` over the `payload` string exactly as it arrives; the SDK checks it before
it parses anything, so there is no canonical form. The payload must have exactly those six keys. Each host is exactly
`{ address, apiOrigin }`: a checksummed address and an `https` origin with no path. Times are unix seconds. A list
may be valid for at most 90 days (the owner signs for 30). `hosts: []` is valid and closes the region.
`parseSignedRegionHosts(fileText, { region, signer })` is exported and throws `RegionHostListError` (`fault`).

**Signing a list (project owner)** — from `packages/sdk-core`, after a build:

```bash
node scripts/sign-region-hosts.mjs new-key signer-keystore.json          # once: prints the address for .env.test
node scripts/sign-region-hosts.mjs sign hosts.json --keystore signer-keystore.json   # writes uk.json to upload
node scripts/sign-region-hosts.mjs verify https://s5-uk.platformlessai.ai/region-hosts/uk.json --min-days 7
```

`sign` checks every host on-chain (active, and registered at exactly its listed origin) and this machine's clock
against the chain's, refuses a list not newer than the published one, and writes only a file the SDK's own verifier
accepts. It refuses to run if the address in `.env.test` is not the one the built SDK carries. The key comes from a
keystore file or the `REGION_SIGNER_KEY` variable of the process environment, never from the command line. `--prepare`, then `--payload` with
`--signature`, signs in two steps with a key that never touches the machine. `verify` judges a file exactly as an SDK will (it fails a list dated more than a day ahead, for example), and
`verify --min-days N` exits 1 when fewer than N days are left: run it on a schedule, because an expired list stops
every job in the region.

**Building sdk-core** needs `REGION_HOST_LIST_SIGNER_UK` (the signing address) in `.env.test` or the environment.
Without it the build stops; `pnpm pack` also refuses a bundle that does not carry it. The host-cli Docker image takes
it as `--build-arg REGION_HOST_LIST_SIGNER_UK=<address>`.

### Identity in a region

The S5 identity is separate per region. It is derived one way from the seed you supply (or, with `privatekey` /
`aa-signer`, from the private-key seed), with the region as a label:

```
regional seed = entropyToS5Phrase( HKDF-SHA256( ikm  = the 16 seed bytes of the base phrase (checksum checked),
                                                salt = empty,
                                                info = "fabstir-s5-region-v1:" + region,   // e.g. "...:uk"
                                                L    = 16 ) )
```

The derivation is fixed for good: changing it would orphan every regional account. The same wallet therefore has a
different S5 public key in each region, and nothing is copied between regions.

- **Supply the base seed every time.** Never feed back a seed the SDK derived, or the user lands on a third identity and
  their files appear lost. `getS5Seed()` refuses in a region (`STORAGE_REGION_SEED_SEALED`), as do `AuthManager`'s
  `getS5Seed`, `authenticate` and `initializeS5`. `setS5Seed(base)` derives through the same entry point.
- **No address-derived identity in a region.** A sign-in with no supplied seed and no private key (metamask, signer,
  Base Account) is refused (`STORAGE_REGION_SEED_REQUIRED`). A supplied seed equal to the address-derived seed of the
  session's address (or the Base Account's primary account), on any supported chain, is refused
  (`STORAGE_REGION_SEED_REFUSED`, `reason: 'ADDRESS_DERIVED'`). A phrase s5js would reject is refused with
  `reason: 'INVALID_PHRASE'`.
- **No seed cache in a region:** nothing is read from or written to `localStorage`.
- **Every SDK instance needs it**, including an orchestrator sub-instance with `skipS5: true`: in a region a signer
  sign-in without `seedPhrase` is refused even when the instance stores nothing. Pass `storageRegion` and the base seed
  to every instance you build (`@fabstir/orchestrator`'s `SessionPool` does this for its own).
- **A region starts empty.** A user's Global files, conversations, settings and RAG databases do not appear in a
  region: it is a different identity on a different portal, and nothing is copied.

Exported: `deriveRegionalS5Seed(basePhrase, region)`, `s5PhraseToSeedBytes(phrase)`, `REGION_SEED_INFO_PREFIX`.

**Test vectors** (region `uk`):

| Base phrase | UK phrase |
|---|---|
| `abandon adjust boy rush advice believe inform achieve alter club rural educate address peace myself` | `address will hate have public window job square action joke loud mixture bold code wedding` |
| `zone zone zone zone zone zone zone zone zone zone zone zone dump say blind` | `obvious paper public rabbit alter time often quality night million come rage cable must tide` |
| `against onion flag author which north tell nobody suffer prepare wake vote circle bring safety` | `joy cave sport cover history have hence gesture blue hair academy billion also nowhere error` |

The base phrases are the canonical encodings of the bytes `00 01 … 0f`, sixteen `ff` bytes, and the first 16 bytes of
`SHA-256("fabstir-region-vector-3")`. The phrase is read as s5js reads it: case, spacing and letters after each word's
third do not change the result.

### Capability flag

`SDK_CAPABILITIES.storageRegion === true`.

## Confidential Storage (sdk-core 1.39.0)

From 1.39.0 the SDK **seals** what it stores on S5 for RAG and for the conversation log: it encrypts and authenticates
each file with XChaCha20-Poly1305 under keys derived from the S5 seed and the wallet address. Nothing is required to turn
it on. Check `SDK_CAPABILITIES` before relying on it.

| What | Where on S5 | Sealed |
|---|---|---|
| RAG databases: manifests, vector chunks, document bodies | `home/rag/v1/{dbId}/…` (paths carry no database name, file name or address) | yes |
| Conversation log | `home/sessions/v2/{owner}/{id}/log` from 1.39.24 (no address, no session id; `{owner}` and `{id}` are derived from the identity). Before: `home/sessions/{address}/{sessionId}/conversation.json` | yes |
| User settings | `home/user/v2/{owner}/settings` from 1.39.24 (before: `home/user/settings.json`, plaintext) | yes, from 1.39.24 |
| Session groups | from 1.39.56: `home/session-groups/v3/{owner}/{gg}/{group}/record` and one `…/{chat}` head per chat, the messages in parts with no path ([one file per chat](#session-groups-one-file-per-chat-13956)). 1.39.24-1.39.55: `home/session-groups/v2/{owner}/{id}`, still read, never written. Before: `home/session-groups/{address}/{groupId}.json`, encrypted | yes, from 1.39.24 |
| `storeExchange`, `updateSessionSummary`, `getRecentExchanges`, `save/loadConversationPlaintext`, `save/loadConversationEncrypted`, `loadConversationWithMetadata`, `saveHierarchy`, `loadHierarchy` | — | **removed in 1.39.24**; `store({ encrypt: false })` throws `STORAGE_PLAINTEXT_REFUSED` |

**1.39.24 (Milestone B2).** Nothing is left in plaintext, and no path names the wallet or a session:
- **Conversation logs** move to opaque paths:
  - A log at its old path is still read.
  - The next write, or `migrateLegacyConversationLogs()` (run it on unlock as before), moves it. The report gains
    `moved`.
  - If a tab on an older SDK writes at the old path after the move, the migration merges its messages into the moved
    log rather than dropping them. Keep the stale-build guard, so such tabs reload.
  - `listConversations()` / `listSessions()` now list sealed logs. Before, they listed none. Each log is opened to find
    its id.
  - `clearAll()` really clears. Before, it removed nothing.
- **User settings** are sealed, one file per identity. The older shared plaintext file names no identity, so it is
  adopted only while this identity has no sealed settings. It is then sealed at this identity's path and deleted.
  Once an identity has sealed settings, the shared file is left alone, unless it is that identity's own leftover
  (same `lastUpdated`). On a shared S5 seed, a second address that signs in later starts with no settings, because the
  first one to read took the shared file. `clearUserSettings()` leaves a sealed cleared record, so after a reset
  `getUserSettings()` returns `null` and the shared file is never adopted again.
- **Session groups** are sealed at opaque paths. A legacy group is read, sealed and its old file deleted on first load.
  If both copies exist (an older SDK edited the old file after the move), the newer by `updatedAt` wins.
- **One directory per identity.** `{owner}` is derived from the identity, so two addresses on one S5 seed never list,
  overwrite or clear each other's logs, settings or session groups.
- **Whose database is it?** Each sealed database carries a small sealed `owner` file that only its identity can open.
  It is written at the first commit, so databases from before 1.39.24 get it at their next write.
  `listUnreadableDatabases()` offers a broken database only when that file opens, or when one of this identity's
  coherence heads names it. `deleteDatabaseById` refuses any other with `RAG_DATABASE_NOT_OWNED`.
- **RAG**:
  - Only the vector chunks that changed are re-sealed and written (`incrementalRagChunks`).
  - A sealed database that can never be opened is listed by `vectorRAGManager.listUnreadableDatabases()` →
    `[{ dbId, code }]` and removed with `deleteDatabaseById(dbId)` (`unreadableDatabaseCleanup`).
  - Expired coherence heads are pruned.
- **`managers/DocumentManager`** keeps no S5 client of its own; it connected to a fixed peer, ignoring the configured
  portal. Documents live in the instance; `initialize()` takes no arguments. RAG document bodies are stored sealed by
  `VectorRAGManager` as before.

Flags: `sealedSettings`, `opaqueConversationLogs`, `sealedSessionGroups`, `incrementalRagChunks`,
`unreadableDatabaseCleanup`.

- **Confidentiality depends on the seed.** With a password-derived seed (the vault), sealed data is confidential. With
  an address-derived seed (`generateS5SeedFromAddress`), anyone who knows the address can derive the keys: sealing is
  then only obfuscation.
- Each sealed file is 46 bytes larger than its content.
- Earlier SDKs stored the same data in plaintext. `migrateToSealedStorage()` moves it and deletes the plaintext (below).

### Requirements

- **`@julesl23/s5js` exactly `0.9.0-beta.56`** — the dependency and any override. With another version,
  `authenticate()` rejects `S5JS_UNSUPPORTED_VERSION` (`retryable: false`).
- **A secure origin with IndexedDB and Web Locks** (every current browser). Without them RAG writes refuse
  `RAG_COHERENCE_UNAVAILABLE`, and `startSession` with the conversation log on refuses before funding. In jsdom tests,
  provide `navigator.locks` and `fake-indexeddb`. React Native (Hermes) needs a `structuredClone` polyfill.

### SDK_CAPABILITIES

```typescript
import { SDK_CAPABILITIES } from '@fabstir/sdk-core';

SDK_CAPABILITIES.sealedRagStorage;           // RAG manifests, chunks and bodies are sealed
SDK_CAPABILITIES.sealedConversationLog;      // the conversation log is sealed
SDK_CAPABILITIES.conversationLogOptOut;      // conversationLog: false writes nothing to the log
SDK_CAPABILITIES.ragDocumentApi;             // addPendingDocument / putDocumentBody / getDocumentBody / …
SDK_CAPABILITIES.ragLegacyMigration;         // migrateToSealedStorage and its two halves
SDK_CAPABILITIES.fundedSetupErrorCarriesIds; // a failure after funding carries sessionId and jobId
SDK_CAPABILITIES.searchIntentFromUserText;   // 1.39.2: web search is decided on the user's text, not the RAG block
SDK_CAPABILITIES.imageIntentSkipsRagTurns;   // 1.39.2: a user turn that carries RAG context never routes to images
SDK_CAPABILITIES.ltxEntryFpsAndResolutionRule; // 1.39.3: validateJob applies a v26 entry's fps list and resolutionRule
SDK_CAPABILITIES.ltxModelFromTemplate;       // 1.39.3: each job runs on its template's model; ltxModelId is ignored
SDK_CAPABILITIES.ltxModelFamilyFromEntry;    // 1.39.4: the family comes from the entry's sidecar (VFX Passes → NVIDIA)
SDK_CAPABILITIES.ltxProofTimeoutWindow;      // 1.39.4: createLtxSession / generate take proofTimeoutWindow (seconds)
SDK_CAPABILITIES.ltxRelightProofWindowDefault; // 1.39.5: a passes session defaults to proofTimeoutWindow 3600
SDK_CAPABILITIES.ltxSessionDuration;         // 1.39.6: createLtxSession / generate take sessionDuration; passes default 14400
SDK_CAPABILITIES.ltxRefineHdRule;            // 1.39.7: validateJob knows resolutionRule "refine-hd" (Refine Details)
SDK_CAPABILITIES.ltxDiv64UhdRule;            // 1.39.8: validateJob knows resolutionRule "div64-uhd" (Refine Details at 4K)
SDK_CAPABILITIES.ltxSpeedField;              // 1.39.9: LtxJob.speed (Slow Motion) forwarded; validateJob checks [0.025, 1.0]
SDK_CAPABILITIES.hostEndpointFromRegistry;   // 1.39.10: an explicit host without an endpoint reads its apiUrl from the registry
SDK_CAPABILITIES.hostLivenessBeforeFunding;  // 1.39.10: a chosen / looked-up host must answer /v1/health before funding
```

`SDK_CAPABILITIES` is frozen. Read a flag with optional chaining (`SDK_CAPABILITIES?.conversationLogOptOut`) so an older
build reads as "not supported" instead of throwing.

### migrateToSealedStorage

```typescript
async migrateToSealedStorage(opts?: {
  onProgress?: (e: MigrationProgress) => void;     // { phase: 'rag' | 'logs', done, total, item }
  discardUnreadable?: DiscardUnreadable;          // { [databaseName]: { chunks?: number[]; bodies?: string[] } }
}): Promise<{ rag: RagMigrationReport; logs: LogMigrationReport }>
```

Moves every RAG database and conversation log an earlier SDK stored in plaintext to sealed storage, verifies the sealed
copy by reading it back, and only then deletes the plaintext. It is idempotent and resumable, and it also cleans up after
browser tabs still running an older build.

- **Run it on every unlock**, without awaiting it on the unlock's critical path (the log half lists every conversation
  directory on every run).
- `onProgress` never decides the run: one that throws, or rejects, is warned about and ignored.
- `discardUnreadable` is the **user's** consent to migrate a database **without exactly** the unreadable items a `failed`
  entry named (`entry.unreadable`). Never pass it by default.
- The two halves are also available on their own: `VectorRAGManager.migrateLegacyRagStorage(opts)` and
  `StorageManager.migrateLegacyConversationLogs(opts)`.

**Throws** (otherwise it resolves, and each database's outcome is in its entry):

| Code | retryable | Meaning |
|---|---|---|
| `MIGRATION_INCOMPLETE` | its causes' | One half threw. `details.rag` / `details.logs` carry the report that completed; `details.ragError` / `details.logsError` the error of the half that did not. Run again only when `details.retryable` is true. |
| `STORAGE_UNAVAILABLE` | false | Storage did not start at sign-in. Authenticate again. |
| `STORAGE_NOT_AVAILABLE` | false | This SDK instance has no storage (`hostOnly` or `skipS5`). Run the migration on the main, signed-in instance. |
| `AUTH_SUPERSEDED` | false | A sign-out or another sign-in happened while it ran; `details` as `MIGRATION_INCOMPLETE`'s. Ignore it: the next sign-in's run finishes the work. |
| `NOT_AUTHENTICATED` | false | Called while signed out or during a sign-in. |

#### Report types

```typescript
interface RagMigrationReport {
  startedAt: number;
  finishedAt: number;
  databases: RagMigrationEntry[];
  purgedRoots: string[];                 // whole legacy roots removed (the old DocumentManager's)
  unrecognisedFiles?: string[];          // files the migration does not own — kept, never deleted
  purgeErrors?: Array<{ root: string; code: string }>;
}

interface RagMigrationEntry {
  name: string;
  status: 'migrated' | 'adopted-after-seal' | 'purged-leftover' | 'purged-deleted' | 'purged-orphan'
        | 'purged-after-delete' | 'failed' | 'anomaly';
  vectors: number;
  documents: number;
  adopted?: string[];          // documents an outdated tab uploaded after the migration — now pending: embed them
  discarded?: string[];        // legacy documents not carried over (removed since, or a body with no entry)
  missingBodies?: string[];    // documents whose body the sealed copy lacks — re-upload them
  missingChunks?: number[];    // legacy chunks that did not exist — their vectors were already lost: re-embed
  repairedBodies?: string[];   // bodies a later run supplied to documents an earlier run recorded without one
  unreadable?: { chunks?: number[]; bodies?: string[] };          // see discardUnreadable
  discardedUnreadable?: { chunks?: number[]; bodies?: string[] }; // left out with the user's consent
  unrecognisedFiles?: string[]; // files outside the legacy layout in this database's directory — kept
  legacyKept?: boolean;        // some plaintext was not removed yet (see below)
  purgeError?: string;         // why the purge stopped, when a failure stopped it
  error?: string;              // on 'failed' / 'anomaly'
  code?: string;               // on 'failed': always set
  retryable?: boolean;         // on 'failed': whether running again may help
}

interface LogMigrationReport {
  sealed: number;
  alreadySealed: number;
  purged: string[];            // plaintext files older SDKs left beside the logs
  failed: Array<{ id: string; error: string; code: string; retryable: boolean }>;
  unrecognisedFiles?: string[];
}
```

- `purged-*` statuses are clean-ups, not failures.
- **`legacyKept: true`** means the sealed copy is committed and verified, but some plaintext is still on S5: an
  outdated tab wrote to it during the run, this browser could not record the sealed copy's head (storage full or
  blocked), or the sealed copy still lacks a body (`missingBodies`). A later run finishes the purge. It is not a
  failure, and no data is at risk.
- **A `failed` entry** carries `code` and `retryable`. `RAG_DATABASE_MOVED` (retryable) means another device or an
  outdated tab changed that database during the run: nothing was committed for it — run again. For any other code, run
  again when `retryable` is true; otherwise leave it to the next unlock.
- **`RAG_LEGACY_UNREADABLE`** names the unreadable items in `unreadable`. Retry while `retryable` is true; when it is
  false, ask the user and pass `discardUnreadable: { [entry.name]: entry.unreadable }`.
- **`anomaly`** (and `RAG_MANIFEST_CORRUPT`): the legacy data is not what any SDK wrote. Nothing is migrated or purged;
  offer an export and `deleteDatabase(name)`.

### RAG documents (VectorRAGManager)

Document entries, their status and their bodies change only through these calls. Each is one locked, sealed commit, so
two tabs never overwrite each other's changes.

```typescript
const rag = sdk.getVectorRAGManager();

await rag.addPendingDocument(db, { id, name, size, ... }); // add, or replace a pending entry (retry-safe)
await rag.putDocumentBody(db, id, body);                  // string | Uint8Array — reads back with exactly this type and bytes
const body = await rag.getDocumentBody(db, id);           // string | Uint8Array
await rag.updateDocumentStatus(id, 'ready', { vectorCount }, db); // always pass the database
await rag.removeDocument(db, id);                         // the entry and its sealed body (its vectors: deleteByMetadata)
const pending = await rag.getPendingDocuments(db);
const databases = await rag.refreshDatabases();           // drops caches, re-reads: the complete entries
await rag.deleteDatabase(db);                             // everything under the name, sealed and legacy
```

- **Use the SDK's ids** (they carry a timestamp and a random part) and never reuse one. A document removed and
  re-added under its id is a new document.
- **Never write under `home/vector-databases/**` or `home/rag/**` yourself.** Writes there are refused
  (`RAG_PLAINTEXT_WRITE_REFUSED`). Use `refreshDatabases()` instead of poking caches.
- **`refreshDatabases()`** returns the complete entries (document arrays, dimensions, `isPublic`). `listDatabases()` is
  synchronous and counts only. Changes from other tabs and devices show in the lists within 30 s; `refreshDatabases()`
  forces it.
- **`addVectors`** takes a real array of `{ id: string, vector: number[], metadata?: object }` with no holes: pass
  `Array.from(embedding)` for a `Float32Array`. Anything else refuses `RAG_VECTORS_INVALID`. **`deleteVectors`** takes an
  array of ids (`Array.from(set)`); anything else refuses `RAG_VECTOR_IDS_INVALID`.
- **Results are read-only.** `listVectors`, `getVector(s)` and search return the store's cached objects: an edit would
  be sealed by the next write. `structuredClone` a result before changing it.
- **`RAG_DATABASE_MOVED`** (retryable) from a read or a write: another tab or device moved a legacy database to sealed
  storage under the call. Retry the same call at once, at most 2–3 times.
- Errors: `RAG_DOCUMENT_NOT_FOUND`, `RAG_DOCUMENT_BODY_MISSING` (listed, no body yet), `RAG_DOCUMENT_INVALID`,
  `RAG_DOCUMENT_ALREADY_READY`, `RAG_DATABASE_NOT_FOUND`, `RAG_DATABASE_EXISTS`, `RAG_DATABASE_NAME_INVALID` — all
  `retryable: false`.

### The conversation log

The log is sealed automatically: `saveConversation(conversation)` no longer takes encryption options. To keep a session
out of the log entirely, pass **`conversationLog: false`** on the session config (`startSession`,
`registerDelegatedSession`) and/or on each prompt's `PromptOptions`.

```typescript
const sm = sdk.getStorageManager();

await sm.appendMessages(conversationId, [question, answer]); // one exchange: all or none, in call order
await sm.appendMessage(conversationId, message);             // one message
await sm.updateConversationMetadata(conversationId, { status: 'ended' }); // no-op when there is no log
const conversation = await sm.loadConversation(conversationId);
await sm.assertConversationLogWritable();                    // before paying for a card session that logs
```

- `appendMessages` takes an array of message objects with no holes; anything else refuses
  `STORAGE_CONVERSATION_INVALID` (`retryable: false`) before anything is written. An empty array creates the log.
- `saveConversation` needs `{ messages: [...] }` of plain data (no functions, symbols or cycles); otherwise
  `STORAGE_CONVERSATION_INVALID`.
- A sealed log that does not open reads as `SEALED_OPEN_FAILED`.

### Funding errors: never thrown without the ids

`startSession` and `registerDelegatedSession` report every failure after money moved with the ids needed to use or
release the session (`TranscodeManager.submitTranscodeWithLoadBalancing` is not covered yet — planned for 1.39.1). All
of these are `retryable: false`: act on the code.

| Code | details | What to do |
|---|---|---|
| `SESSION_FUNDED_SETUP_FAILED` | `sessionId`, `jobId` (bigint), `stage`, `cause`, `registered?`, `committed?` | The session is funded. Use or release it by its ids. With `committed: true` the setup actually completed: use it. |
| `SESSION_ID_UNRESOLVED` | `txHash` | The funding transaction was sent; its session id could not be read. Never fund again: look it up by the hash. |
| `SESSION_FUNDING_UNCERTAIN` | `cause` | The send failed without a hash and may have been broadcast. Never start again automatically: ask the user to check the wallet's activity. |
| `SESSION_NOT_FUNDED` | | Nothing moved. The user may start again. |

### Errors and the retry rule

- **Retry only when `details.retryable === true`.** An absent flag means no.
- **`details.committed === true`** on a storage error: the write landed on S5; only this browser could not record it
  (storage full or blocked). Never retry it and never roll back the UI's state. A RAG write's error then carries its
  result in `details.result`; `createSession`'s carries `details.sessionId`.
- New codes in 1.39.0, all `retryable: false` unless stated: `S5JS_UNSUPPORTED_VERSION`, `SEALED_OPEN_FAILED`,
  `STORAGE_SEALER_MISSING`, `STORAGE_NOT_AVAILABLE`, `RAG_PLAINTEXT_WRITE_REFUSED`, `RAG_COHERENCE_UNAVAILABLE`,
  `RAG_CHUNK_UNREADABLE`, `RAG_DELETE_INCOMPLETE`, `RAG_DOCUMENT_NOT_FOUND`, `RAG_DOCUMENT_ALREADY_READY`,
  `RAG_DOCUMENT_BODY_MISSING`, `RAG_DOCUMENT_INVALID`, `RAG_DOCUMENT_ARRAYS_READONLY`, `RAG_MANIFEST_CORRUPT`,
  `RAG_LEGACY_UNREADABLE` (its own verdict), `RAG_MIGRATION_FAILED` (its own verdict), `RAG_MIGRATION_VERIFY_FAILED`,
  `RAG_DATABASE_MOVED` (**retryable**), `RAG_LOCK_TIMEOUT` (**retryable**), `RAG_DISCOVERY_INCOMPLETE` (**retryable**),
  `RAG_VECTORS_INVALID`, `RAG_VECTOR_IDS_INVALID`, `RAG_FILTER_INVALID`, `STORAGE_CONVERSATION_INVALID`,
  `STORAGE_MANAGER_DISPOSED`, `SESSION_GROUP_MANAGER_DISPOSED`, `RAG_MANAGER_DISPOSED`, `AUTH_SUPERSEDED`,
  `MIGRATION_INCOMPLETE` (its causes' verdict), and the funding codes above.
- New in 1.39.56: `STORAGE_ITEM_TOO_LARGE` (`details.bytes`, `limit`, `where`; not retryable) and
  `SESSION_GROUP_SCOPE_INVALID` (a `SessionGroupStorage.save` scope that names a chat the group does not hold; not
  retryable). A failed `addMessage` save keeps its own code and gains `details.kept: true`.

### Session groups: memory first (1.39.25)

`SessionGroupManager` keeps every group it has loaded in memory and saves it on each change (from 1.39.56, only what
changed: see [one file per chat](#session-groups-one-file-per-chat-13956)). Until 1.39.24
a list could put an older stored copy over newer memory, and the next save wrote it back. From 1.39.25
(`SDK_CAPABILITIES.sessionGroupMemoryFirst`):

- **A stored copy replaces a group in memory only when its `updatedAt` is strictly later.** That can only be a copy
  another tab or device wrote. A read that predates one of this manager's own saves changes nothing. This holds for
  `listSessionGroups` and for a `getSessionGroup` load.
- **`listSessionGroups(owner)`** reads storage, then returns memory's state:
  - a new object for each group on every call, as before (with new `chatSessions` and `chatSessionsData` containers);
    the chats inside are the manager's own objects;
  - a group whose create has not been saved yet (or whose save failed) is included, after the stored ones;
  - a group deleted in memory is not returned, even if the read still had it.
- **Every change stamps `updatedAt` later than the stamp before it**, and every save writes the group as it is in memory
  when the save runs.
- **`addMessage`** appends to the chat as it is when its turn comes. If the chat was deleted while the call waited, it
  rejects with `Session … not found`.
- **A change whose save failed stays in memory** and is written by the next save of that group. A list no longer
  reverts it. The one exception, from 1.39.26, is `deleteSessionGroup`: if its save fails it rejects and the group is
  not deleted. Call it again to retry.

```typescript
// The owner's groups as memory holds them: synchronous, no storage read. Empty until a list or a load has run.
const groups = sessionGroupManager.getCachedSessionGroups(owner);

// Change a stored chat. The function runs when this call's turn under the group's lock comes,
// after every addMessage queued before it; the group is then saved.
const session = await sessionGroupManager.updateChatSession(groupId, sessionId, owner, (session) => {
  session.metadata.customTitle = 'Tax questions';   // or: session.messages.splice(-2)
});
```

`updateChatSession`:
- The function must be synchronous. An `async` function is refused before it runs (`INVALID_MUTATOR`). Any other
  function that returns a promise is refused after its synchronous part ran.
- It does not touch the chat's `updated`. Set it in the function when the change should count as activity. From
  1.39.26 it always moves the chat's `revision` (below).
- The change reaches memory when the call's turn comes, not at the call. Keep your own optimistic state until it
  resolves.
- If the save fails it throws and the change stays in memory. Call again with `() => {}` to save it; do not run the
  same change twice.
- It returns the manager's own chat object.

Until 1.39.56, two tabs that changed the same group each saved the whole group, and the last save won. From 1.39.56
each chat is saved on its own: see [one file per chat](#session-groups-one-file-per-chat-13956).

**1.39.31: a failed save fails a creation.** `createSessionGroup` and `startChatSession` reject with the save's own
error. Before 1.39.31 both logged the failure and returned as if saved.
- `STORAGE_OFFLINE` or `STORAGE_CLEANUP`: nothing reached S5, because the connection check refuses before the write.
  The new group, or chat, is removed from memory: it is not listed and cannot be fetched, and a retry creates exactly
  one.
- Any other error (a timeout, an S5 error, "network persistence could not be verified"): the write may have landed.
  The group or chat stays in memory and is listed, so the next save of the group carries it. Do not retry the create
  then; list instead.
- A new chat is added, saved and, when the save is refused, withdrawn in one turn under the group's lock, so no other
  save of the group carries it.
- A `listSessionGroups()` made while a creation's save is in flight can show the new group; if that save is refused,
  the next list does not.
- The other save paths are unchanged: they reject and keep the change in memory. With no storage attached, both
  methods still create in memory only.

**1.39.26: `ChatSession.revision`** (`SDK_CAPABILITIES.sessionGroupChatRevision`). The manager stamps `revision` (epoch
milliseconds) on every change it makes to a chat: `startChatSession`, `addMessage`, `updateChatSession`, and
`updateSessionGroup` for each chat you pass as a new object. Do not set it; copy it with the chat (`{ ...chat }` does).

- When a list adopts a group another tab wrote, each chat is taken from the copy with the later stamp, where a chat's
  stamp is the later of its `revision` and its `updated`. Your own change to a chat therefore survives another tab
  saving an older copy of the group, whether or not you moved `updated`, and is written back by this tab's next save
  of the group.
- `updated` stays yours: order the chat list by it. A rename or pin through `updateChatSession` moves `revision` only.
- `updateSessionGroup` stamps a chat only when you pass an object the manager has never held, which is what a copy
  is. Passing the whole `chatSessionsData` record therefore marks only the chats you replaced with copies. A chat
  changed in place needs `updateChatSession`.
- Build a whole record from the group as it is now (`getSessionGroup`), never from an older copy: an older chat object
  put back this way replaces the newer one in this tab (it is not stamped, so another tab's later copy still wins the
  merge).
- `deleteSessionGroup` takes effect at its turn under the group's lock: with a save of that group in flight, the group
  is still listed until then.

`SessionGroupManager` is exported from the package root from 1.39.26 (`new SessionGroupManager()` works without
storage, for tests). `SDK_CAPABILITIES.sessionGroupDeleteRestores` marks the `deleteSessionGroup` change.

### Session groups: one file per chat (1.39.56)

Until 1.39.55 a session group was one sealed file holding every chat, and every change, a message included, uploaded
all of it again (5.4 MB per message for a large project, twice per exchange, and a save slower than 15 s on a slow
uplink failed). From 1.39.56 (`SDK_CAPABILITIES.sessionGroupPerChatStorage`):

- A group is stored as a small sealed **record** (its own fields) and one small sealed **head** per chat. A chat's
  messages are in sealed **parts** of about 128 KiB that have no path: the head names them by hash. Adding a message
  uploads one part and the head, whatever the size of the chat or the project (plus the group's record if its own
  fields changed since, and any chat this tab holds unsaved: see below).
- The head is the only commit point: parts are written first, the head last. A failure at any step leaves the chat as
  it was, and the next save writes it again.
- **Existing projects are not moved.** A project's file from 1.39.24-1.39.55 (`home/session-groups/v2/…`) is read
  where it is, and this SDK never writes or deletes it. A chat gets its own files the first time it is changed (that
  one save uploads the whole chat once); a chat nobody changes is read from the old file. Per piece, the later stamp
  wins: the group's fields by `updatedAt`, a chat by the later of its `revision` and `updated`.
- **Going back.** A page on 1.39.24-1.39.55 reads and writes only the old file. It shows each project as that SDK last
  saved it, without what was added under 1.39.56; when 1.39.56 returns, it shows both, each piece by the later stamp.
  A chat changed on both sides keeps the later version whole, and an old SDK's save of the whole group can undo a
  rename made under 1.39.56 (its copy of the group's fields is stamped later). Use going back to get through a day,
  not to run both SDKs side by side for long.
- What the calls return is unchanged: `listSessionGroups` and `getSessionGroup` give every chat with its messages, as
  before. The memory-first rules of 1.39.25, 1.39.26 and 1.39.31 are unchanged.

Behaviour changes (`SDK_CAPABILITIES.sessionGroupSaveRejects`):

- **`addMessage` rejects when its save fails.** Before, it logged the failure and resolved, so a message added after
  a group stopped saving existed only in the open tab. The error keeps its own code (`STORAGE_OFFLINE`, `S5_IO_ERROR`,
  …) and has `details.kept: true`: the message stays in the chat in memory and goes out with the chat's next save.
  **Passing the same message object again does not add it twice**: the call only saves again. So retry with the same
  arguments.
- **`deleteChatSession` rejects when its save fails**, and the chat is put back in memory where it was. Call it
  again to finish the delete. (Before, a second call found nothing to delete, and the chat came back after a reload.)
- **`addMessage` refuses a message over 8 MiB** with `STORAGE_ITEM_TOO_LARGE` (`details.bytes`, `limit`, `where`; not
  retryable) before anything changes. The limit is `STORAGE_ITEM_MAX_BYTES`, measured as the message's CBOR size
  (about its text length). A chat already stored with a larger message keeps working. `updateChatSession` and
  `updateSessionGroup` do not check the 8 MiB limit; a message put in that way that no upload can carry at all (just
  under 32 MiB) makes every save of its group reject with the same code, before anything is uploaded, until it is
  removed (1.39.55 failed every save of such a group, silently).
- **A multi-chat `updateSessionGroup` is saved chat by chat.** If it fails part way, the call rejects, memory holds all
  of it, and the next save writes what is missing.
- **Passing the whole `chatSessionsData` stays cheap and safe.** A chat in it whose content is what this tab last
  loaded or saved writes nothing and is not even read. So a project's untouched chats are not copied, and another
  tab's newer copy of a chat you did not change is not overwritten.
- **A change kept in memory after a failed save still goes out with the group's next save**, whatever that save is
  for (as before): a failed create, rename, chat start, chat change or chat delete, and a chat this tab kept over an
  older stored copy when it adopted another tab's group. A failed `deleteChatSession` may still have landed; the chat
  is back in memory and is written again by that next save.
- `listSessionGroups` leaves out, with a console error, a group that could not be read whole this time (a part that
  would not download after 3 tries), as it always left out a group file that could not be read. Nothing is written or
  deleted, and the group is there at the next list. `getSessionGroup` rejects with the retryable storage error.
- A save that cannot see what it wrote in the group's directory afterwards now rejects `S5_IO_ERROR` ("Session group
  save could not be verified", retryable), not the old "network persistence could not be verified" text.
- Each save of a chat compares all of it with the chat as this tab last stored it and uploads the parts that differ,
  so a change to an earlier message goes out with that chat's next save, `addMessage` included. Make such changes
  through `updateChatSession` or `updateSessionGroup` (the rule since 1.39.26): the SDK cannot tell another tab that
  you changed a message in place.

Two tabs: changes to **different** chats of one group no longer undo each other. In one chat, the later save still
wins, and each save stores a whole chat.

```typescript
try {
  await sessionGroupManager.addMessage(groupId, sessionId, message);
} catch (err: any) {
  if (err.code === 'STORAGE_ITEM_TOO_LARGE') showError('This message is too large to save');
  else if (err.details?.kept) markUnsaved(message);   // retry later with the SAME message object
  else throw err;
}
```

Not changed: every stored byte is sealed as before, and no path names a wallet, group, chat or title. A portal can
now tell roughly how many chats a group has, and which group is written to; it still learns no text, name or id.
Deleting a chat or a group removes its names, not its bytes, as before.


## Storage Management

Handles S5 decentralized storage operations with deterministic seed generation.

### Get StorageManager

```typescript
const storageManager = await sdk.getStorageManager();
```

**Note:** S5 seed phrases are now automatically generated deterministically from your wallet signature. The SDK:
- Generates a unique 15-word seed phrase per wallet
- Caches the seed in localStorage for performance
- No longer requires manual seed phrase configuration

### storeConversation

Stores a conversation in S5.

```typescript
async storeConversation(
  sessionId: string,
  messages: Array<{
    role: 'user' | 'assistant' | 'system';
    content: string;
    timestamp: number;
  }>
): Promise<string>
```

### retrieveConversation

Retrieves a stored conversation.

```typescript
async retrieveConversation(sessionId: string): Promise<{
  messages: Array<{
    role: string;
    content: string;
    timestamp: number;
  }>;
  metadata?: any;
}>
```

### storeSessionMetadata

Stores session metadata.

```typescript
async storeSessionMetadata(
  sessionId: string,
  metadata: {
    model: string;
    provider: string;
    startTime: number;
    config: SessionConfig;
  }
): Promise<string>
```

### User Settings Storage

The StorageManager provides persistent user settings storage via S5 decentralized storage. Settings sync automatically across devices and are cached in-memory for performance.

**Features:**
- **Cross-device synchronization** - Settings stored on S5 are accessible from any device
- **In-memory caching** - 5-minute TTL reduces S5 reads and improves performance
- **Offline mode support** - Returns stale cache when network is unavailable
- **Schema versioning** - Automatic migration system for future schema changes
- **Last-write-wins** - Simple conflict resolution for concurrent updates

#### saveUserSettings(settings: UserSettings): Promise<void>

Save complete user settings object to S5 storage. This overwrites any existing settings.

**Parameters:**
- `settings` (UserSettings) - Complete settings object with all required fields

**Required Fields:**
- `version` - Schema version (use `UserSettingsVersion.V1`)
- `lastUpdated` - Unix timestamp in milliseconds
- `selectedModel` - Currently selected model name

**Throws:**
- `SDKError` with code `STORAGE_NOT_INITIALIZED` - StorageManager not initialized
- `SDKError` with code `INVALID_SETTINGS` - Missing required fields (version, lastUpdated)
- `SDKError` with code `STORAGE_SAVE_ERROR` - Failed to save to S5

**Cache Behavior:**
- Updates in-memory cache immediately after successful save
- Cache is valid for 5 minutes

**Example:**
```typescript
import { UserSettings, UserSettingsVersion } from '@fabstir/sdk-core';

const storageManager = await sdk.getStorageManager();

const settings: UserSettings = {
  version: UserSettingsVersion.V1,
  lastUpdated: Date.now(),
  selectedModel: 'tiny-vicuna-1b.q4_k_m.gguf',
  preferredPaymentToken: 'USDC',
  theme: 'dark',
  lastUsedModels: ['tiny-vicuna-1b.q4_k_m.gguf', 'mistral-7b.q4_k_m.gguf'],
  advancedSettingsExpanded: false
};

try {
  await storageManager.saveUserSettings(settings);
  console.log('Settings saved successfully');
} catch (error) {
  if (error.code === 'STORAGE_SAVE_ERROR') {
    console.error('Failed to save settings:', error.message);
  }
}
```

#### getUserSettings(): Promise<UserSettings | null>

Load user settings from S5 storage. Returns cached value if available within 5-minute TTL.

**Returns:**
- `UserSettings` object if settings exist
- `null` if no settings found (first-time user)

**Throws:**
- `SDKError` with code `STORAGE_NOT_INITIALIZED` - StorageManager not initialized
- `SDKError` with code `INVALID_SETTINGS_STRUCTURE` - Settings schema is invalid or migration failed
- `SDKError` with code `STORAGE_LOAD_ERROR` - Failed to load from S5 and no cache available

**Cache Behavior:**
- Returns cached value if age < 5 minutes
- Fetches from S5 if cache expired or missing
- Caches result (including null for first-time users)

**Offline Mode:**
- Returns stale cache on network errors (even if expired)
- Throws error only if no cache available

**Example:**
```typescript
const storageManager = await sdk.getStorageManager();

try {
  const settings = await storageManager.getUserSettings();

  if (settings) {
    console.log('Last used model:', settings.selectedModel);
    console.log('Theme:', settings.theme || 'default');
    console.log('Payment token:', settings.preferredPaymentToken || 'not set');
  } else {
    console.log('First-time user, no settings found');
    // Initialize with defaults
    await storageManager.saveUserSettings({
      version: UserSettingsVersion.V1,
      lastUpdated: Date.now(),
      selectedModel: 'tiny-vicuna-1b.q4_k_m.gguf', // Default model
      theme: 'auto'
    });
  }
} catch (error) {
  if (error.code === 'INVALID_SETTINGS_STRUCTURE') {
    console.error('Settings corrupted, resetting:', error.message);
    await storageManager.clearUserSettings();
  }
}
```

#### updateUserSettings(partial: PartialUserSettings): Promise<void>

Update specific settings without overwriting the entire object. Merges partial update with existing settings.

**Parameters:**
- `partial` (PartialUserSettings) - Partial settings object (version and lastUpdated excluded)

**Behavior:**
- If settings exist: Merges partial with current settings
- If no settings exist: Creates new settings with partial values
- Always updates `lastUpdated` timestamp
- Preserves `version` field

**Throws:**
- `SDKError` with code `STORAGE_NOT_INITIALIZED` - StorageManager not initialized
- `SDKError` with code `STORAGE_UPDATE_ERROR` - Failed to update settings

**Example:**
```typescript
const storageManager = await sdk.getStorageManager();

// Update only model preference
await storageManager.updateUserSettings({
  selectedModel: 'mistral-7b.q4_k_m.gguf'
});

// Update multiple fields
await storageManager.updateUserSettings({
  theme: 'dark',
  preferredPaymentToken: 'ETH',
  advancedSettingsExpanded: true
});

// Add to recently used models list
const settings = await storageManager.getUserSettings();
const recentModels = settings?.lastUsedModels || [];
await storageManager.updateUserSettings({
  lastUsedModels: [...new Set([newModel, ...recentModels])].slice(0, 5)
});
```

#### clearUserSettings(): Promise<void>

Delete all user settings from S5 storage. Used for "Reset Preferences" functionality.

**Behavior:**
- Deletes settings file from S5
- Invalidates in-memory cache
- No error if settings don't exist

**Throws:**
- `SDKError` with code `STORAGE_NOT_INITIALIZED` - StorageManager not initialized
- `SDKError` with code `STORAGE_CLEAR_ERROR` - Failed to clear settings

**Example:**
```typescript
const storageManager = await sdk.getStorageManager();

// Reset all preferences
try {
  await storageManager.clearUserSettings();
  console.log('Settings reset successfully');

  // Settings are now null
  const settings = await storageManager.getUserSettings();
  console.log(settings); // null
} catch (error) {
  console.error('Failed to reset settings:', error.message);
}
```

#### Cache Behavior

User settings use an in-memory cache with 5-minute TTL for optimal performance:

**Cache Lifecycle:**
1. **First load** - Fetches from S5, caches result
2. **Subsequent loads** - Returns cached value if age < 5 minutes
3. **After 5 minutes** - Cache expired, fetches from S5
4. **After save** - Cache updated immediately
5. **After clear** - Cache invalidated (set to null)

**Cross-Device Sync:**
- Device A saves settings → S5 updated immediately
- Device B reads settings → May see stale cache for up to 5 minutes
- After cache expires → Device B sees Device A's changes

**Manual Cache Bypass:**
```typescript
// Clear cache to force reload from S5
await storageManager.clearUserSettings();
await storageManager.saveUserSettings(newSettings); // This also updates cache
```

#### Offline Mode

The SDK gracefully handles offline scenarios:

**Network Error Handling:**
```typescript
try {
  const settings = await storageManager.getUserSettings();
  // Success: either from cache or S5
} catch (error) {
  // Only throws if network error AND no cache available
  console.error('Offline and no cached settings');
}
```

**Behavior:**
- Network available → Fetch from S5, update cache
- Network error + cache available → Return stale cache (warn in console)
- Network error + no cache → Throw STORAGE_LOAD_ERROR

**Detected Network Errors:**
- Contains "network"
- Contains "timeout"
- Contains "Connection refused"
- Contains "ECONNREFUSED"

#### Schema Versioning

The SDK supports schema migrations for future UserSettings versions:

**Current Version:**
```typescript
export enum UserSettingsVersion {
  V1 = 1,  // Initial version
  V2 = 2   // Model/host selection preferences
}
```

**Version 2 New Fields:**
```typescript
// Host selection mode (added in V2)
export enum HostSelectionMode {
  AUTO = 'auto',           // Weighted algorithm (default)
  CHEAPEST = 'cheapest',   // Lowest price first
  RELIABLE = 'reliable',   // Highest stake + reputation
  FASTEST = 'fastest',     // Lowest latency (placeholder)
  SPECIFIC = 'specific'    // Use preferredHostAddress
}

interface UserSettingsV2 {
  // ... V1 fields preserved ...

  // Model Preferences (NEW in V2)
  defaultModelId: string | null;     // User's default model

  // Host Preferences (NEW in V2)
  hostSelectionMode: HostSelectionMode;  // Selection algorithm
  preferredHostAddress: string | null;   // For SPECIFIC mode
}
```

**Migration System:**
- Automatic migration on load via `getUserSettings()`
- Migrations are transparent to the application
- Always migrates to latest version
- Migration failures throw `INVALID_SETTINGS_STRUCTURE`

**Future Migration Example (V1 → V2):**
```typescript
// If V2 adds new fields, migration automatically:
// 1. Detects V1 settings
// 2. Adds new V2 fields with defaults
// 3. Updates version to V2
// 4. Returns migrated settings
```

**Handling Migration Errors:**
```typescript
try {
  const settings = await storageManager.getUserSettings();
} catch (error) {
  if (error.code === 'INVALID_SETTINGS_STRUCTURE') {
    // Corrupt or unsupported version
    console.error('Settings migration failed:', error.message);

    // Reset to defaults
    await storageManager.clearUserSettings();
    await storageManager.saveUserSettings({
      version: UserSettingsVersion.V1,
      lastUpdated: Date.now(),
      selectedModel: 'default-model'
    });
  }
}
```

### AI Preference Helper Methods

The StorageManager provides convenience methods for managing model and host selection preferences.

#### getDefaultModel(): Promise<ModelInfo | null>

Get the user's default model. Returns `null` if no default is set.

**Returns:**
- `ModelInfo` if a default model is set and exists
- `null` if no default is set or model doesn't exist

**Throws:**
- `Error` if ModelManager not set via `setModelManager()`

**Example:**
```typescript
const storageManager = await sdk.getStorageManager();
storageManager.setModelManager(sdk.getModelManager());

const defaultModel = await storageManager.getDefaultModel();
if (defaultModel) {
  console.log('Default model:', defaultModel.fileName);
} else {
  console.log('No default model set');
}
```

#### setDefaultModel(modelId: string | null): Promise<void>

Set the user's default model. Pass `null` to clear the default.

**Parameters:**
- `modelId` - Model ID to set as default, or `null` to clear

**Throws:**
- `Error` if ModelManager not set
- `Error` if model not found in registry

**Example:**
```typescript
const storageManager = await sdk.getStorageManager();
storageManager.setModelManager(sdk.getModelManager());

// Set a default model
await storageManager.setDefaultModel('0xabc123...'); // Model ID

// Clear the default
await storageManager.setDefaultModel(null);
```

#### getHostSelectionMode(): Promise<HostSelectionMode>

Get the user's host selection mode. Returns `AUTO` if not set.

**Returns:**
- `HostSelectionMode` - Current selection mode

**Example:**
```typescript
import { HostSelectionMode } from '@fabstir/sdk-core';

const storageManager = await sdk.getStorageManager();
const mode = await storageManager.getHostSelectionMode();

switch (mode) {
  case HostSelectionMode.AUTO:
    console.log('Using weighted algorithm');
    break;
  case HostSelectionMode.CHEAPEST:
    console.log('Selecting cheapest hosts');
    break;
  case HostSelectionMode.RELIABLE:
    console.log('Selecting most reliable hosts');
    break;
  case HostSelectionMode.SPECIFIC:
    console.log('Using specific preferred host');
    break;
}
```

#### setHostSelectionMode(mode: HostSelectionMode, preferredHostAddress?: string): Promise<void>

Set the user's host selection mode.

**Parameters:**
- `mode` - HostSelectionMode to set
- `preferredHostAddress` - Required for `SPECIFIC` mode

**Throws:**
- `Error` if `SPECIFIC` mode without `preferredHostAddress`

**Example:**
```typescript
import { HostSelectionMode } from '@fabstir/sdk-core';

const storageManager = await sdk.getStorageManager();

// Use cheapest hosts
await storageManager.setHostSelectionMode(HostSelectionMode.CHEAPEST);

// Use a specific host
await storageManager.setHostSelectionMode(
  HostSelectionMode.SPECIFIC,
  '0x1234567890123456789012345678901234567890'
);

// Back to auto
await storageManager.setHostSelectionMode(HostSelectionMode.AUTO);
```

#### clearAIPreferences(): Promise<void>

Reset all AI preferences to defaults without affecting other settings.

**Behavior:**
- `defaultModelId` → `null`
- `hostSelectionMode` → `AUTO`
- `preferredHostAddress` → `null`

**Example:**
```typescript
const storageManager = await sdk.getStorageManager();

// Reset AI preferences (keeps theme, payment token, etc.)
await storageManager.clearAIPreferences();
```

### Conversation Storage (sealed, sdk-core 1.39.0)

From 1.39.0 every conversation log is **sealed** by the SDK (see
[Confidential Storage](#confidential-storage-sdk-core-1390)). The former `encrypt` / `hostPubKey` options of
`saveConversation` are gone: there is nothing to choose.

#### saveConversation(conversation): Promise<StorageResult>

Saves a conversation to the sealed log. `conversation` needs a `messages` array of plain data (no functions, symbols or
cycles); otherwise it refuses `STORAGE_CONVERSATION_INVALID` (`retryable: false`). A storage failure carries `cause` and
its `retryable` verdict; `details.committed === true` means the write landed (never retry it).

#### loadConversation(conversationId): Promise<ConversationData | null>

Loads a conversation from the log, sealed or (from an earlier SDK) plaintext. A sealed log that does not open refuses
`SEALED_OPEN_FAILED`; a failed read refuses `STORAGE_LOAD_ERROR` with its verdict — never read an error as "no log".

```typescript
await sdk.authenticate('privatekey', { privateKey });

await sdk.saveConversation({
  id: 'conv-123',
  messages: [
    { role: 'user', content: 'Hello!', timestamp: Date.now() },
    { role: 'assistant', content: 'Hi there!', timestamp: Date.now() },
  ],
  metadata: {},
  createdAt: Date.now(),
  updatedAt: Date.now(),
});

const conversation = await sdk.loadConversation('conv-123');
```

`StorageManager` also has `appendMessages`, `appendMessage`, `updateConversationMetadata` and
`assertConversationLogWritable` — see [The conversation log](#the-conversation-log).

#### getHostPublicKey(hostAddress): Promise<string>

Get the public key of a registered host (for the session's end-to-end encryption, which is unchanged).

**Parameters:**
- `hostAddress` (string) - Host's Ethereum address

**Returns:**
- `Promise<string>` - Host's public key (hex string)

**Throws:**
- `SDKError` with code `HOST_NOT_FOUND` - Host not registered
- `SDKError` with code `PUBLIC_KEY_NOT_AVAILABLE` - Host has not set public key

### S5 Connection Handling (v1.4.24+)

The StorageManager includes robust connection handling for mobile browsers where WebSocket connections frequently die due to background tab throttling, device sleep, or network switching.

#### Connection Status

##### getConnectionStatus(): S5ConnectionStatus

Get the current S5 WebSocket connection status.

**Returns:**
- `'connected'` - WebSocket is open and ready
- `'connecting'` - WebSocket is establishing connection
- `'disconnected'` - WebSocket is closed or in error state

**Example:**
```typescript
const storageManager = await sdk.getStorageManager();
const status = storageManager.getConnectionStatus();
console.log('S5 connection:', status); // 'connected' | 'connecting' | 'disconnected'
```

#### Sync Status

##### getSyncStatus(): SyncStatus

Get the current sync status for UI indicators.

**Returns:**
- `'synced'` - All operations completed successfully
- `'syncing'` - Currently processing queued operations
- `'pending'` - Operations queued, waiting for connection
- `'error'` - Last operation failed after retries

**Example:**
```typescript
const status = storageManager.getSyncStatus();
if (status === 'pending') {
  console.log(`${storageManager.getPendingOperationCount()} operations waiting`);
}
```

##### getPendingOperationCount(): number

Get the number of operations waiting in the queue.

**Returns:**
- `number` - Count of pending PUT/DELETE operations

##### getLastError(): Error | null

Get the last error if sync status is 'error'.

**Returns:**
- `Error` - The error that caused the 'error' status
- `null` - No error (status is not 'error')

##### onSyncStatusChange(callback): () => void

Subscribe to sync status changes. Callback fires immediately with current status.

**Parameters:**
- `callback` (function) - Called with new status on each change

**Returns:**
- `() => void` - Unsubscribe function

**Example:**
```typescript
const unsubscribe = storageManager.onSyncStatusChange((status) => {
  switch (status) {
    case 'synced':
      hideSpinner();
      showGreenCheck();
      break;
    case 'syncing':
      showSpinner();
      break;
    case 'pending':
      showYellowWarning(`${storageManager.getPendingOperationCount()} pending`);
      break;
    case 'error':
      showRedError(storageManager.getLastError()?.message);
      break;
  }
});

// Cleanup on component unmount
useEffect(() => unsubscribe, []);
```

#### Retry Operations

##### putWithRetry(path, data): Promise<void>

PUT operation with automatic retry and queue support.

**Behavior:**
- If connected: Executes with up to 5 retries (exponential backoff: 1s, 2s, 4s, 8s, 16s)
- If disconnected: Queues operation, resolves when connection restored and operation succeeds

**Parameters:**
- `path` (string) - S5 storage path
- `data` (any) - Data to store

**Throws:**
- `SDKError` with code `STORAGE_NOT_INITIALIZED` - StorageManager not initialized
- `SDKError` with code `STORAGE_RETRY_EXHAUSTED` - Failed after 5 retries
- `SDKError` with code `STORAGE_QUEUE_FULL` - Queue exceeded 100 operations

##### getWithRetry(path): Promise<any>

GET operation with automatic retry (no queue - reads need immediate response).

**Parameters:**
- `path` (string) - S5 storage path

**Returns:**
- `Promise<any>` - Retrieved data

**Throws:**
- `SDKError` with code `STORAGE_NOT_INITIALIZED` - StorageManager not initialized
- `SDKError` with code `STORAGE_RETRY_EXHAUSTED` - Failed after 5 retries

##### deleteWithRetry(path): Promise<boolean>

DELETE operation with automatic retry and queue support.

**Parameters:**
- `path` (string) - S5 storage path

**Returns:**
- `Promise<boolean>` - True if deleted

**Throws:**
- `SDKError` with code `STORAGE_NOT_INITIALIZED` - StorageManager not initialized
- `SDKError` with code `STORAGE_RETRY_EXHAUSTED` - Failed after 5 retries
- `SDKError` with code `STORAGE_QUEUE_FULL` - Queue exceeded 100 operations

#### Manual Sync

##### forceSync(): Promise<void>

Manually trigger reconnection and flush queued operations. Useful for UI "retry" buttons.

**Example:**
```typescript
// Retry button handler
retryButton.onclick = async () => {
  try {
    await storageManager.forceSync();
    console.log('Sync successful');
  } catch (error) {
    console.error('Sync failed:', error.message);
  }
};
```

#### Cleanup

##### cleanup(): void

Clean up connection handlers and reject pending operations. Call when disposing the SDK.

**Example:**
```typescript
// On app shutdown
storageManager.cleanup();
```

#### Auto-Reconnect Behavior (1.39.30)

The StorageManager redials S5 by itself whenever the connection drops, in Node and in a browser alike. This covers a
portal restart, a network drop, and a machine waking from sleep. No browser event is needed.

- **Backoff.** The first attempt comes about a second after the drop. The waits then double, 2, 4, 8, 16 and 32 s,
  and settle at 60 s. Each wait has jitter, from half the delay to the full delay. Only one attempt is ever in flight,
  and each attempt is s5js's `reconnect()`, which waits up to 10 s. The retry timer does not keep a Node process alive.
  A link that drops again within 30 s of reconnecting keeps the waits growing, so a flapping portal is not redialled
  every second. A link that stays up for 30 s starts the next outage over at 1 s.
- **Browser hints.** When the tab becomes visible or the network comes back online, the next attempt starts at once
  instead of waiting out the backoff.
- **Queued writes flush** as soon as the connection is back. A `putWithRetry`/`deleteWithRetry` queued while
  disconnected no longer waits for `forceSync()`. The two queue whenever S5 is not connected, which includes while a
  reconnect is in progress. A write whose flush meets another drop stays queued for the next reconnect. Before, it
  was rejected.
- **Logs.** One line each: `S5 connection lost; reconnecting`, then `S5 still unreachable after N attempts; retrying
  every 60s` (once), then `S5 reconnected after N attempt(s), Xs`.
- **Storage calls wait for the connection.** Every asynchronous call on `getS5Client().fs` waits when S5 is not
  connected, and so does `getS5Client().downloadByCID`. That includes the SDK's own conversation, settings, session
  group and RAG storage. The call joins the reconnect attempt in flight, or starts one at once, and runs once
  connected. If that attempt fails, the call rejects with `STORAGE_OFFLINE` (`details.retryable: true`) and nothing
  reaches s5js. A write made while disconnected would otherwise be kept only locally: s5js sends registry updates to
  connected peers only, and nothing re-sends them later. While connected, no call waits. After `cleanup()` or
  `dispose()` nothing reconnects that store, so a call made while disconnected rejects with `STORAGE_CLEANUP`
  (`retryable: false`).
- **Not detected: a half-open socket.** When a peer vanishes without closing the TCP connection, s5js reports
  `connected` until TCP gives up, because it has no ping.

##### whenConnected(): Promise<void>

Resolves at once when S5 is connected. Otherwise it resolves when the reconnect attempt in flight, or one it starts,
connects. If that attempt fails it rejects with `STORAGE_OFFLINE` (retryable). Use it before a batch of work that
needs storage at the end; storage calls themselves already wait. It throws `STORAGE_NOT_INITIALIZED` before
`initialize()` and `STORAGE_MANAGER_DISPOSED` after `dispose()`. Capability flag: `SDK_CAPABILITIES.s5AutoReconnect`.

```typescript
await storageManager.whenConnected();       // S5 is connected now, or this threw STORAGE_OFFLINE
await storageManager.getS5Client().fs.put(path, bytes);
```

#### Complete UI Integration Example

```typescript
import { FabstirSDKCore, SyncStatus } from '@fabstir/sdk-core';

function ChatApp() {
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('synced');
  const [pendingCount, setPendingCount] = useState(0);
  const storageManagerRef = useRef<StorageManager | null>(null);

  useEffect(() => {
    const init = async () => {
      const sdk = new FabstirSDKCore({ /* config */ });
      await sdk.authenticate('privatekey', { privateKey });
      const storageManager = await sdk.getStorageManager();
      storageManagerRef.current = storageManager;

      // Subscribe to sync status
      const unsubscribe = storageManager.onSyncStatusChange((status) => {
        setSyncStatus(status);
        setPendingCount(storageManager.getPendingOperationCount());
      });

      return () => {
        unsubscribe();
        storageManager.cleanup();
      };
    };

    init();
  }, []);

  const handleRetry = async () => {
    await storageManagerRef.current?.forceSync();
  };

  return (
    <div>
      {/* Sync status indicator */}
      <SyncIndicator status={syncStatus} pendingCount={pendingCount} />

      {syncStatus === 'error' && (
        <button onClick={handleRetry}>Retry Sync</button>
      )}

      {/* Chat UI */}
    </div>
  );
}

function SyncIndicator({ status, pendingCount }: { status: SyncStatus; pendingCount: number }) {
  switch (status) {
    case 'synced':
      return <span className="text-green-500">✓ Synced</span>;
    case 'syncing':
      return <span className="text-blue-500">⟳ Syncing...</span>;
    case 'pending':
      return <span className="text-yellow-500">⏳ {pendingCount} pending</span>;
    case 'error':
      return <span className="text-red-500">✗ Sync error</span>;
  }
}
```

#### Types

```typescript
// Connection status from S5.js
export type S5ConnectionStatus = 'connected' | 'connecting' | 'disconnected';

// Sync status for UI
export type SyncStatus = 'synced' | 'syncing' | 'pending' | 'error';
```

## RAG and Vector Databases

The SDK includes a complete **Retrieval-Augmented Generation (RAG)** system that enhances LLM responses by retrieving relevant context from user documents.

> **1.39.0:** RAG databases are sealed on S5, and document entries and bodies are managed through the RAG document API
> (`addPendingDocument`, `putDocumentBody`, `getDocumentBody`, `updateDocumentStatus`, `removeDocument`,
> `refreshDatabases`). Never read or write the RAG paths on S5 directly. See
> [Confidential Storage](#confidential-storage-sdk-core-1390).

### Quick Start

```typescript
// 1. Get RAG managers
const vectorRAGManager = sdk.getVectorRAGManager();
const embeddingService = new HostAdapter({ hostUrl: 'http://host:8080' });
const documentManager = new DocumentManager({
  embeddingService,
  vectorManager: vectorRAGManager,
  databaseName: 'my-knowledge-base'
});

// 2. Create vector database
await vectorRAGManager.createSession('my-knowledge-base');

// 3. Upload document
const result = await documentManager.processDocument(file);
console.log(`Added ${result.chunks} chunks`);

// 4. Start RAG-enhanced session
sessionManager.setVectorRAGManager(vectorRAGManager);
sessionManager.setEmbeddingService(embeddingService);

const { sessionId } = await sessionManager.startSession({
  hostUrl: process.env.NEXT_PUBLIC_TEST_HOST_1_URL || 'http://localhost:8083',
  jobId: 123n,
  modelName: 'llama-3',
  chainId: ChainId.BASE_SEPOLIA,
  ragConfig: {
    enabled: true,
    databaseName: 'my-knowledge-base',
    topK: 5,
    threshold: 0.2  // Production-tested with all-MiniLM-L6-v2 embeddings
  }
});

// 5. Send prompts - RAG context automatically injected
await sessionManager.sendPrompt(sessionId, 'What does the document say about...?');
```

### VectorRAGManager

Manages vector databases and semantic search operations.

**Architecture**: VectorRAGManager uses a hybrid approach:
- **Storage**: S5VectorStore for decentralized persistence (S5 network)
- **Search**: In-memory native JavaScript vector database for fast semantic search
- **Deferred Embeddings**: Uploads documents without embeddings, generates them later during sessions

**Key Features**:
- ✅ Cross-device sync via S5 decentralized storage
- ✅ Chunked storage (10K vectors per chunk for efficiency)
- ✅ Virtual folder hierarchies for organization
- ✅ Pending/ready document tracking for deferred embeddings
- ✅ Browser and Node.js compatible

**Storage Layer**: See [S5VectorStore API](./S5_VECTOR_STORE_API.md) for detailed storage documentation.

#### Get VectorRAGManager

```typescript
const vectorRAGManager = sdk.getVectorRAGManager();
```

#### createSession

Creates a new vector database.

```typescript
async createSession(databaseName: string, config?: DatabaseConfig): Promise<string>
```

**Parameters:**
- `databaseName` - Unique identifier for the database
- `config` - Optional configuration (dimensions, metric, encryption)

**Returns:** Database session ID

**Example:**
```typescript
const sessionId = await vectorRAGManager.createSession('my-docs', {
  dimensions: 384,
  metric: 'cosine',
  encryption: true
});
```

#### addVector / addVectors

Adds vector(s) to database.

```typescript
async addVector(
  databaseName: string,
  id: string,
  vector: number[],
  metadata?: VectorMetadata
): Promise<void>

async addVectors(
  databaseName: string,
  vectors: VectorInput[]
): Promise<AddVectorResult>
```

**Example:**
```typescript
// Single vector
await vectorRAGManager.addVector('docs', 'doc-1', embedding, {
  content: 'Document text...',
  title: 'Getting Started',
  category: 'tutorial'
});

// Batch vectors
const result = await vectorRAGManager.addVectors('docs', [
  { id: 'doc-1', vector: emb1, metadata: { content: '...' } },
  { id: 'doc-2', vector: emb2, metadata: { content: '...' } }
]);
console.log(`Added ${result.added}, failed ${result.failed}`);
```

#### search

Searches for similar vectors.

```typescript
async search(
  databaseName: string,
  queryVector: number[],
  topK: number,
  options?: SearchOptions
): Promise<SearchResult[]>
```

**Parameters:**
- `queryVector` - Query embedding (384 dimensions)
- `topK` - Number of results to return
- `options.threshold` - Minimum similarity score (0-1)
- `options.filter` - Metadata filter (MongoDB-style)
- `options.includeVectors` - Include vector arrays in results

**Returns:**
```typescript
interface SearchResult {
  id: string;
  score: number;
  metadata: VectorMetadata;
  vector?: number[];
}
```

**Example:**
```typescript
const queryEmbedding = await embeddingService.embed('search query');
const results = await vectorRAGManager.search('docs', queryEmbedding, 5, {
  threshold: 0.2,  // Production-tested: 0.2 works best with all-MiniLM-L6-v2
  filter: {
    $and: [
      { category: 'tutorial' },
      { $gte: { createdAt: Date.now() - 86400000 * 30 } }
    ]
  }
});

results.forEach(r => {
  console.log(`${r.metadata.title} (score: ${r.score})`);
});
```

#### searchMultipleDatabases

Searches across multiple databases simultaneously.

```typescript
async searchMultipleDatabases(
  databaseNames: string[],
  queryVector: number[],
  options: SearchOptions
): Promise<SearchResult[]>
```

**Example:**
```typescript
const results = await vectorRAGManager.searchMultipleDatabases(
  ['user-docs', 'shared-docs', 'public-wiki'],
  queryEmbedding,
  { topK: 10, threshold: 0.2 }  // Production-tested threshold
);
```

#### deleteVector / deleteByMetadata

Deletes vectors from database.

```typescript
async deleteVector(databaseName: string, id: string): Promise<void>

async deleteByMetadata(
  databaseName: string,
  filter: MetadataFilter
): Promise<DeleteResult>
```

**Example:**
```typescript
// Delete single vector
await vectorRAGManager.deleteVector('docs', 'doc-1');

// Delete by metadata
const result = await vectorRAGManager.deleteByMetadata('docs', {
  $lt: { createdAt: Date.now() - 86400000 * 365 } // Older than 1 year
});
console.log(`Deleted ${result.deletedCount} old documents`);
```

#### Folder Operations

Organize vectors in virtual folder hierarchies.

```typescript
// Move to folder
await vectorRAGManager.moveToFolder('docs', 'doc-1', '/tutorials/python');

// Search in folder
const results = await vectorRAGManager.searchInFolder(
  'docs',
  '/tutorials',
  queryVector,
  5,
  { recursive: true }
);

// List folders
const folders = vectorRAGManager.listFolders('docs');
console.log('Folders:', folders);

// Folder statistics
const stats = vectorRAGManager.getFolderStatistics('docs', '/tutorials');
console.log('Vectors in folder:', stats.vectorCount);
```

#### Database Management

```typescript
// Get metadata
const metadata = vectorRAGManager.getDatabaseMetadata('docs');
console.log('Created:', metadata.createdAt);

// Get statistics
const stats = vectorRAGManager.getDatabaseStats('docs');
console.log('Total vectors:', stats.vectorCount);

// List all databases
const databases = vectorRAGManager.listDatabases();
databases.forEach(db => console.log(db.databaseName));

// Delete database
await vectorRAGManager.deleteDatabase('old-docs');

// Vacuum (reclaim storage)
const vacuumStats = await vectorRAGManager.vacuum('docs');
console.log(`Freed ${vacuumStats.spaceFreed} bytes`);
```

#### Deferred Embeddings

Methods for managing documents in the **deferred embeddings workflow**, where documents are uploaded without embeddings and processed later during an active session.

##### getPendingDocuments

Gets all documents awaiting embedding generation across all vector databases.

```typescript
async getPendingDocuments(sessionGroupId?: string): Promise<PendingDocument[]>
```

**Parameters:**
- `sessionGroupId` - Optional: Filter by session group (currently not implemented)

**Returns:** Array of pending documents with database context

```typescript
interface PendingDocument {
  id: string;
  fileName: string;
  fileSize: number;
  fileType: string;
  uploadedAt: number;
  status: 'pending' | 'processing' | 'failed';
  embeddingProgress?: number;  // 0-100 percentage
  embeddingError?: string;
  vectorCount?: number;
  databaseName: string;  // Which database this document belongs to
}
```

**Example:**
```typescript
// Get all pending documents
const pending = await vectorRAGManager.getPendingDocuments();
console.log(`Found ${pending.length} documents awaiting embeddings`);

pending.forEach(doc => {
  console.log(`${doc.fileName} (${doc.databaseName}): ${doc.status}`);
  if (doc.embeddingProgress !== undefined) {
    console.log(`  Progress: ${doc.embeddingProgress}%`);
  }
  if (doc.embeddingError) {
    console.log(`  Error: ${doc.embeddingError}`);
  }
});
```

**When to Use:**
- Display pending documents UI
- Start background embedding generation during session
- Show progress indicators for embedding processing
- Identify failed documents needing retry

**See Also:**
- `SessionManager.generateEmbeddings()` - Generate embeddings for pending documents
- `VectorRAGManager.updateDocumentStatus()` - Update document status after processing

##### updateDocumentStatus

Updates the embedding status of a document. Automatically moves document from `pendingDocuments[]` to `readyDocuments[]` when status is set to 'ready'.

```typescript
async updateDocumentStatus(
  documentId: string,
  status: 'pending' | 'processing' | 'ready' | 'failed',
  updates?: {
    vectorCount?: number;
    embeddingProgress?: number;
    embeddingError?: string;
  }
): Promise<void>
```

**Parameters:**
- `documentId` - Unique document identifier
- `status` - New embedding status
- `updates.vectorCount` - Number of vectors generated (for 'ready' status)
- `updates.embeddingProgress` - Progress percentage (0-100, for 'processing' status)
- `updates.embeddingError` - Error message (for 'failed' status)

**Example:**
```typescript
// Update to processing status
await vectorRAGManager.updateDocumentStatus(
  'doc-123',
  'processing',
  { embeddingProgress: 45 }
);

// Update to ready status (moves to readyDocuments[])
await vectorRAGManager.updateDocumentStatus(
  'doc-123',
  'ready',
  { vectorCount: 150 }
);

// Update to failed status
await vectorRAGManager.updateDocumentStatus(
  'doc-456',
  'failed',
  { embeddingError: 'Host disconnected during embedding generation' }
);

// Retry failed document (reset to pending)
await vectorRAGManager.updateDocumentStatus(
  'doc-456',
  'pending'
);
```

**Workflow:**
```typescript
// 1. Upload document (UI adds to pendingDocuments[])
const fileContent = await file.text();
const docId = `doc-${Date.now()}`;

// 2. Start session with host
const { sessionId } = await sessionManager.startSession({...});

// 3. Get pending documents
const pending = await vectorRAGManager.getPendingDocuments();

// 4. Process each pending document
for (const doc of pending) {
  try {
    // Update to processing
    await vectorRAGManager.updateDocumentStatus(
      doc.id,
      'processing',
      { embeddingProgress: 0 }
    );

    // Generate embeddings
    const vectors = await sessionManager.generateEmbeddings(
      sessionId,
      doc.fileContent
    );

    // Update progress
    await vectorRAGManager.updateDocumentStatus(
      doc.id,
      'processing',
      { embeddingProgress: 50 }
    );

    // Add to vector database
    await vectorRAGManager.addVectors(doc.databaseName, vectors);

    // Update to ready (moves to readyDocuments[])
    await vectorRAGManager.updateDocumentStatus(
      doc.id,
      'ready',
      { vectorCount: vectors.length }
    );
  } catch (error) {
    // Update to failed
    await vectorRAGManager.updateDocumentStatus(
      doc.id,
      'failed',
      { embeddingError: error.message }
    );
  }
}
```

**Status Transitions:**
- `pending` → `processing` → `ready` (success path)
- `pending` → `processing` → `failed` (error path)
- `failed` → `pending` (retry)
- `ready` documents are moved to `readyDocuments[]` array

**See Also:**
- `SessionManager.generateEmbeddings()` - Generate embeddings for document
- `VectorRAGManager.getPendingDocuments()` - Get all pending documents

### DocumentManager

Handles document processing, text extraction, chunking, and embedding generation for RAG.

**Supported File Types:**

| Format | Extension | Processing Method |
|--------|-----------|-------------------|
| Plain Text | `.txt` | Direct text extraction |
| Markdown | `.md` | Direct text extraction |
| HTML | `.html` | Tag stripping + text |
| PDF | `.pdf` | Client-side pdfjs extraction |
| Word | `.docx` | Client-side mammoth extraction, loaded on the first Word file (1.39.43). `.doc` (Word 97 to 2003) is refused: "Word 97 to 2003 (.doc) files are not supported; please save as .docx" |
| PNG | `.png` | Host OCR + Description |
| JPEG | `.jpg`, `.jpeg` | Host OCR + Description |
| WebP | `.webp` | Host OCR + Description |
| GIF | `.gif` | Host OCR + Description |

#### extractText / detectDocumentType (root exports, 1.39.43)

For attaching a file's text to a prompt without a vector database. Both run in the page; nothing is uploaded.

```typescript
import { extractText, detectDocumentType } from '@fabstir/sdk-core';

try {
  const { text, metadata } = await extractText(file, detectDocumentType(file.name));
  // metadata: { extractedAt, characterCount, wordCount }
} catch (error) {
  showError((error as Error).message); // plain sentences, written to be shown as they are
}
```

- `detectDocumentType(fileName)` returns `'txt' | 'md' | 'html' | 'pdf' | 'docx' | 'png' | 'jpeg' | 'webp' | 'gif'`, or
  throws `Unsupported file format: <ext>`. A `.doc` throws `Word 97 to 2003 (.doc) files are not supported; please
  save as .docx`.
- `extractText(file, type)` checks the size first (`File is empty`; `File size exceeds maximum (50MB): <n> bytes`) and
  refuses a file named `.doc` with the message above, whatever `type` is passed. Image types are refused
  (`Unsupported document type: <type>`): send images with `sendPromptStreaming(..., { images })`.
- Word: mammoth is loaded the first time a `.docx` is read, as a separate chunk in your bundle; headings, paragraphs,
  list items and table cells come out as plain paragraphs in reading order (list markers and formatting are dropped).
  Errors, each one plain sentence with the library's detail on `error.cause`:
  - `Failed to extract text from DOCX: the document contains no text`
  - `Failed to extract text from DOCX: the file is damaged or is not a Word document`
  - `Failed to extract text from DOCX: the document is password-protected; please remove the password and try again`
  - `Failed to extract text from DOCX: the file could not be read`
  - `Failed to extract text from DOCX: the Word reader could not be loaded`
  - a Word 97 to 2003 file renamed `.docx` gets the `.doc` message.
- Not to be confused with `DocumentManager.extractText(documentId, databaseName)`, which returns an uploaded
  document's cached text.
- An image-only PDF returns empty text without an error; a Word file with no text is an error.

#### Constructor

```typescript
import { DocumentManager } from '@fabstir/sdk-core';

const documentManager = new DocumentManager({
  embeddingService: hostAdapter  // Required for processDocument
});
```

**Options:**
- `embeddingService` - EmbeddingService instance (HostAdapter, OpenAIAdapter, or CohereAdapter)

#### processDocument

Processes a document or image: extracts text, chunks it, and generates embeddings.

**For images**, automatically uses HostAdapter's `processImage()` to call host OCR and description endpoints.

```typescript
async processDocument(
  file: File,
  options?: ChunkingOptions & UploadOptions
): Promise<ChunkResult[]>
```

**Options:**
- `chunkSize` - Tokens per chunk (default: 500)
- `overlap` - Token overlap between chunks (default: 50)
- `splitBySentence` - Split on sentence boundaries
- `splitByParagraph` - Split on paragraph boundaries
- `onProgress` - Progress callback

**Returns:**
```typescript
interface ChunkResult {
  chunk: DocumentChunk;
  embedding: number[];  // 384-dimensional vector
}

interface DocumentChunk {
  id: string;
  text: string;
  metadata: {
    documentId: string;
    documentName: string;
    documentType: DocumentType;
    index: number;
    startOffset: number;
    endOffset: number;
    tokenCount?: number;
  };
}
```

**Example (Text Document):**
```typescript
const chunks = await documentManager.processDocument(pdfFile, {
  chunkSize: 500,
  overlap: 50,
  onProgress: (progress) => {
    // progress.currentStep: "Extracted 1,234 words"
    console.log(`${progress.stage}: ${progress.progress}%`);
  }
});

console.log(`Processed ${chunks.length} chunks`);
```

**Example (Image - automatic OCR):**
```typescript
// Images work the same way - SDK handles OCR automatically
const chunks = await documentManager.processDocument(screenshotPng, {
  onProgress: (progress) => {
    // progress.currentStep: "Image processed: OCR confidence 95%"
    console.log(`${progress.stage}: ${progress.progress}%`);
  }
});

// chunks[0].chunk.text contains extracted OCR text
```

#### embedText

Embeds a single text string for RAG query embedding.

```typescript
async embedText(
  text: string,
  type?: 'document' | 'query'
): Promise<{ embedding: number[]; text: string; tokenCount: number }>
```

**Example:**
```typescript
// Embed user's question for vector search
const queryEmbedding = await documentManager.embedText(
  "What is the main topic?",
  'query'
);

// Use queryEmbedding.embedding for vector similarity search
const results = await sessionManager.searchVectors(
  sessionId,
  queryEmbedding.embedding,
  5,     // topK
  0.3    // threshold
);
```

#### uploadDocument

Uploads a document to S5 storage (requires initialization).

```typescript
async uploadDocument(
  file: File,
  databaseName: string,
  options?: UploadOptions
): Promise<UploadResult>
```

#### uploadBatch

Uploads multiple documents in parallel.

```typescript
async uploadBatch(
  files: File[],
  databaseName: string,
  options?: BatchOptions
): Promise<BatchResult[]>
```

**Example:**
```typescript
const results = await documentManager.uploadBatch(files, 'my-docs', {
  concurrency: 3,
  continueOnError: true,
  onProgress: ({ completed, total, currentFile }) => {
    console.log(`${completed}/${total}: ${currentFile}`);
  }
});

const successful = results.filter(r => r.success).length;
console.log(`Uploaded ${successful}/${results.length} files`);
```

#### deleteDocument

Deletes a document from registry and S5 storage.

```typescript
async deleteDocument(databaseName: string, documentId: string): Promise<void>
```

#### listDocuments

Lists all documents in a database.

```typescript
async listDocuments(databaseName: string): Promise<DocumentMetadata[]>
```

### Embedding Services

Three embedding adapters for different deployment scenarios.

#### HostAdapter (Recommended for Production)

Zero-cost, host-side embeddings using local models. Also supports **image processing** via OCR and description endpoints.

```typescript
import { HostAdapter } from '@fabstir/sdk-core/embeddings';

const hostAdapter = new HostAdapter({
  hostUrl: 'https://your-host:8080',
  chainId: 84532,  // Optional, defaults to Base Sepolia
  model: 'all-MiniLM-L6-v2',
  dimensions: 384
});
```

**Benefits:**
- Zero API costs
- 9x faster than target (11ms vs 100ms)
- No third-party data exposure
- GDPR compliant
- **Image OCR support** (PNG, JPEG, WebP, GIF)

##### processImage

Processes an image using host's `/v1/ocr` and `/v1/describe-image` endpoints in parallel.

```typescript
async processImage(file: File): Promise<ImageProcessingResult>
```

**Returns:**
```typescript
interface ImageProcessingResult {
  description: string;        // From /v1/describe-image (Florence-2)
  extractedText: string;      // From /v1/ocr (PaddleOCR)
  ocrConfidence: number;      // 0.0-1.0
  combinedText: string;       // "[Image Description]\n...\n\n[Extracted Text]\n..."
  processingTimeMs: number;
}
```

**Example:**
```typescript
const result = await hostAdapter.processImage(screenshotFile);

console.log(`OCR confidence: ${(result.ocrConfidence * 100).toFixed(0)}%`);
console.log(`Extracted text: ${result.extractedText}`);
console.log(`Description: ${result.description}`);

// Combined text is ready for chunking/embedding
console.log(`Combined: ${result.combinedText}`);
```

**Note:** `processImage()` is called automatically by `DocumentManager.processDocument()` when the file is an image type. You typically don't need to call it directly.

#### OpenAIAdapter

External API using OpenAI embeddings.

```typescript
import { OpenAIAdapter } from '@fabstir/sdk-core/embeddings';

const embeddingService = new OpenAIAdapter({
  apiKey: process.env.OPENAI_API_KEY,
  model: 'text-embedding-3-small',
  dimensions: 384,
  maxRetries: 3
});
```

**Cost:** ~$0.02 per 1M tokens

**Note:** OpenAIAdapter does not support image processing. Use HostAdapter for image RAG.

#### CohereAdapter

External API using Cohere embeddings.

```typescript
import { CohereAdapter } from '@fabstir/sdk-core/embeddings';

const embeddingService = new CohereAdapter({
  apiKey: process.env.COHERE_API_KEY,
  model: 'embed-english-v3.0',
  dimensions: 384
});
```

**Cost:** ~$0.10 per 1M tokens

**Note:** CohereAdapter does not support image processing. Use HostAdapter for image RAG.

### Permissions and Sharing

Control access to vector databases with fine-grained permissions.

#### PermissionManager

```typescript
import { PermissionManager } from '@fabstir/sdk-core/permissions';

const permissionManager = new PermissionManager(ownerAddress, {
  auditLogger: true
});

// Grant permissions
permissionManager.grant('docs', readerAddress, 'reader');
permissionManager.grant('docs', writerAddress, 'writer');

// Check permissions
const canWrite = permissionManager.check('docs', 'write', userAddress);

// Revoke permissions
permissionManager.revoke('docs', userAddress);

// List permissions
const permissions = permissionManager.listPermissions('docs');

// Get audit logs
const logs = permissionManager.getAuditLogs('docs');
```

**Permission Levels:**
- **reader** - Read-only access (search)
- **writer** - Read + write access (add/update/delete vectors)
- **owner** - Full control (manage permissions, delete database)

#### SharingManager

```typescript
import { SharingManager } from '@fabstir/sdk-core/sharing';

const sharingManager = new SharingManager({
  permissionManager: sdk.getPermissionManager()
});

// Create invitation
const invitation = await sharingManager.createInvitation({
  databaseName: 'docs',
  recipientAddress: '0x123...',
  role: 'reader',
  expiresIn: 86400000 // 24 hours
});

console.log('Invitation code:', invitation.invitationCode);

// Generate access token
const token = await sharingManager.generateAccessToken({
  databaseName: 'docs',
  role: 'reader',
  expiresIn: 3600000,   // 1 hour
  usageLimit: 100       // Max 100 uses
});

// Revoke invitation
await sharingManager.revokeInvitation(invitationId);
```

### RAG Configuration in Sessions

Enable RAG when starting LLM sessions.

```typescript
const { sessionId } = await sessionManager.startSession({
  hostUrl: process.env.NEXT_PUBLIC_TEST_HOST_1_URL || 'http://localhost:8083',
  jobId: 123n,
  modelName: 'llama-3',
  chainId: ChainId.BASE_SEPOLIA,
  ragConfig: {
    enabled: true,
    databaseName: 'my-knowledge-base',
    topK: 5,                    // Retrieve top 5 most similar chunks
    threshold: 0.2,             // Production-tested: 0.2 works with all-MiniLM-L6-v2
    conversationMemory: {
      enabled: true,
      maxMessages: 10,          // Store last 10 messages
      includeRecent: 5,         // Always include 5 most recent
      similarityThreshold: 0.8  // For historical retrieval
    }
  }
});
```

### Monitoring RAG Performance

```typescript
const session = sessionManager.getSession(sessionId.toString());
console.log('RAG Metrics:', {
  contextsRetrieved: session.ragMetrics.contextsRetrieved,
  avgSimilarity: session.ragMetrics.avgSimilarityScore,
  retrievalTime: session.ragMetrics.retrievalTimeMs,
  tokensAdded: session.ragMetrics.tokensAdded
});
```

### Comprehensive Documentation

For complete RAG documentation, see:

- **[RAG API Reference](./RAG_API_REFERENCE.md)** - Complete API documentation
- **[RAG Implementation Plan](./IMPLEMENTATION_CHAT_RAG.md)** - Implementation progress and architecture
- **[RAG Manual Testing](./RAG_MANUAL_TESTING_GUIDE.md)** - Testing host embedding endpoints
- **[RAG Node Integration](./node-reference/RAG_SDK_INTEGRATION.md)** - Host-side integration guide

## Treasury Management

Manages treasury operations and fee distribution.

### Get TreasuryManager

```typescript
const treasuryManager = sdk.getTreasuryManager();
```

### getTreasuryInfo

Gets treasury information.

```typescript
async getTreasuryInfo(): Promise<TreasuryInfo>
```

**Returns:**
```typescript
interface TreasuryInfo {
  address: string;
  balance: string;
  feePercentage: number;
  totalCollected: string;
}
```

### getTreasuryBalance

Gets treasury balance for a specific token.

```typescript
async getTreasuryBalance(tokenAddress: string): Promise<string>
```

### getAccumulatedNative

Gets accumulated native token (ETH/BNB) treasury balance from JobMarketplace contract.

```typescript
async getAccumulatedNative(): Promise<bigint>
```

**Returns:** Accumulated native treasury balance as bigint (in wei)

**Example:**
```typescript
const treasuryManager = sdk.getTreasuryManager();

const nativeBalance = await treasuryManager.getAccumulatedNative();
console.log('Treasury ETH:', ethers.formatEther(nativeBalance));
```

**Note:** This method automatically handles fallback to old contract method names (`accumulatedTreasuryETH`) for backward compatibility.

### withdrawTreasuryFunds

Withdraws funds from treasury (admin only).

```typescript
async withdrawTreasuryFunds(
  tokenAddress: string,
  amount: string
): Promise<string>
```

## Client Manager

The ClientManager provides client-side operations for model selection, host discovery, and job management.

### Get ClientManager

```typescript
const clientManager = sdk.getClientManager();
```

**Note:** ClientManager requires authentication before use. Added in latest SDK update.

### selectHostForModel

Selects the best host for a specific model based on requirements.

```typescript
async selectHostForModel(
  modelId: string,
  requirements?: {
    maxCostPerToken?: number;
    minReputation?: number;
    requiredCapabilities?: string[];
    preferredLocation?: string;
  }
): Promise<HostInfo | null>
```

**Example:**
```typescript
const host = await clientManager.selectHostForModel(
  '0x0b75a2061e70e736924a30c0a327db7ab719402129f76f631adbd7b7a5a5bced',
  {
    maxCostPerToken: 300,
    minReputation: 80,
    requiredCapabilities: ['streaming']
  }
);
```

### getModelAvailability

Gets availability information for a specific model across the network.

```typescript
async getModelAvailability(modelId: string): Promise<{
  totalHosts: number;
  activeHosts: number;
  averageCostPerToken: number;
  locations: string[];
}>
```

### estimateJobCost

Estimates the cost for a job based on expected token usage.

```typescript
async estimateJobCost(
  modelId: string,
  expectedTokens: number,
  hostAddress?: string
): Promise<{
  estimatedCost: string;
  pricePerToken: number;
  hostAddress: string;
}>
```

**Example:**
```typescript
const estimate = await clientManager.estimateJobCost(
  modelId,
  1000, // Expected 1000 tokens
  hostAddress
);
console.log(`Estimated cost: $${estimate.estimatedCost}`);
```

### createInferenceJob

Creates an inference job with automatic model and host validation.

```typescript
async createInferenceJob(
  modelSpec: {
    repo: string;
    fileName: string;
  },
  hostAddress: string,
  config: SessionConfig
): Promise<{
  sessionId: bigint;
  jobId: bigint;
  txHash: string;
}>
```

### getHostsByModel

Gets all hosts that support a specific model.

```typescript
async getHostsByModel(modelId: string): Promise<HostInfo[]>
```

**Example:**
```typescript
const hosts = await clientManager.getHostsByModel(modelId);
console.log(`Found ${hosts.length} hosts supporting this model`);

// Sort by cost
const sortedHosts = hosts.sort((a, b) =>
  a.metadata.costPerToken - b.metadata.costPerToken
);
```

## WebSocket Communication

Real-time communication for streaming responses.

### WebSocketClient

```typescript
import { WebSocketClient } from '@fabstir/sdk-core';
```

### Constructor

```typescript
new WebSocketClient(url: string, options?: WebSocketOptions)
```

**Options:**
```typescript
interface WebSocketOptions {
  reconnect?: boolean;
  reconnectInterval?: number;
  maxReconnectAttempts?: number;
  heartbeatInterval?: number;
}
```

### connect

Establishes WebSocket connection.

```typescript
async connect(): Promise<void>
```

### sendMessage

Sends a message through WebSocket and waits for response.

```typescript
async sendMessage(message: WebSocketMessage): Promise<string>
```

### onMessage

Registers a message handler and returns unsubscribe function.

```typescript
onMessage(handler: (data: any) => void): () => void
```

### disconnect

Closes the WebSocket connection gracefully.

```typescript
async disconnect(): Promise<void>
```

### isConnected

Check if WebSocket is connected.

```typescript
isConnected(): boolean
```

> `isConnected()` reports **transport liveness**, which is true again the moment an automatic
> reconnect completes — it cannot distinguish the connection you initialized from a silent
> replacement the node has no session for. State bound to a particular connection (a session
> key) must compare **generations** instead.

### getConnectionGeneration

Identity of the current connection: 1 after the first successful connect, incremented on every
reconnect (1.38.2+).

```typescript
getConnectionGeneration(): number
```

### onConnectionChange

Subscribe to connection identity changes; the handler receives the new generation on every
successful open, including the first. Returns an unsubscribe function. On a generation change
the client also **discards** any frames queued for the previous connection — they were built
for a connection (and, if encrypted, a key registration) that no longer exists, so replaying
them would send wrong requests, not late ones.

```typescript
onConnectionChange(handler: (generation: number) => void): () => void
```

### getReadyState

Get WebSocket connection state.

```typescript
getReadyState(): number
```

**Example:**
```typescript
const ws = new WebSocketClient('ws://localhost:8080');
await ws.connect();

// Register message handler (returns unsubscribe function)
const unsubscribe = ws.onMessage((data) => {
  console.log('Received:', data);
});

// Send message and wait for response
const response = await ws.sendMessage({
  type: 'inference',
  sessionId: '123',
  prompt: 'Hello'
});

// Check connection status
if (ws.isConnected()) {
  console.log('WebSocket is connected');
}

// Clean up
unsubscribe();
await ws.disconnect();
```

## Contract Integration

### SessionJobManager

Direct contract interaction for session jobs.

```typescript
const sessionJobManager = sdk.getSessionJobManager();
```

#### createSessionJob

Creates a session job directly on the blockchain.

```typescript
async createSessionJob(params: SessionJobParams): Promise<SessionResult>
```

**Parameters:**
```typescript
interface SessionJobParams {
  provider: string;
  signer: ethers.Signer;
  tokenAddress: string;     // USDC address
  depositAmount: string;     // Amount in smallest units
  modelId: string;           // Required bytes32 model ID (Phase 18: modelless sessions removed)
  sessionConfig: {
    pricePerToken: bigint;
    duration: bigint;
    proofInterval: bigint;
    proofTimeoutWindow?: number; // Proof timeout in seconds (60-3600, default: 300)
  };
}

interface SessionResult {
  sessionId: bigint;
  txHash: string;
  receipt: TransactionReceipt;
}
```

#### submitCheckpointProof

Submits checkpoint proof as provider.

**February 2026 Update:** Signature parameter removed. Authentication is now via `msg.sender == session.host` check on-chain.

```typescript
async submitCheckpointProof(
  sessionId: bigint,
  tokensClaimed: number,
  proofHash: string,
  proofCID: string,
  deltaCID: string = ''
): Promise<string>
```

**Parameters:**
- `sessionId` - The session/job ID
- `tokensClaimed` - Number of tokens being claimed
- `proofHash` - bytes32 keccak256 hash of the proof data
- `proofCID` - S5 CID pointing to the full proof data
- `deltaCID` - Optional S5 CID for delta/incremental proof data

#### completeSessionJob

Completes a session job.

```typescript
async completeSessionJob(
  sessionId: bigint,
  conversationCID: string
): Promise<string>
```

### Delegate-Pays Authorization (SDK-level, sdk-core 1.21.0+)

High-level API for the **delegate-pays** model: a generated hot EOA (the "delegate") spends a payer's **on-chain-capped USDC allowance** — no host pinning, no raw private-key custody. The user keeps control via a hard on-chain cap (`usdc.approve(jobMarketplace, cap)`); a looping agent physically cannot overspend it. These methods wrap the contract-level calls in [V2 Direct Payment Delegation](#v2-direct-payment-delegation-february-2026) below.

> **Delegated sessions are USDC-only** (V2 delegation rejects native token) and the **delegate never settles** — the host settles the job on WebSocket disconnect. Only the payer or host may complete a delegated session.
>
> **The `payer` MUST be an account distinct from the chat primary** (use the existing Coinbase sub-account). ERC-20 allowance is keyed `(owner=payer, spender=marketplace)` and shared across all of that payer's delegates, so reusing the chat primary would let a coding agent drain chat's allowance, and `revokeDelegate`'s `approve(0)` would break chat.

#### authenticateAsDelegate

Authenticates with a plain EOA delegate `signer` while recording the `payer` whose USDC funds sessions. Reuses the `'signer'` auth path (managers initialise as normal), then sets `authMode = 'delegate'` and propagates the payer to the PaymentManager. After this, `startSession` routes through the delegate path transparently — `SessionManager` is unchanged.

```typescript
await sdk.authenticateAsDelegate({ signer: ethers.Signer, payer: string }): Promise<void>
sdk.getDelegatePayer(): string | undefined   // the payer recorded in delegate mode
```

Throws `SDKError` `DELEGATE_SIGNER_MISSING` (no signer) or `DELEGATE_PAYER_MISSING` (missing/zero payer) before authenticating. `disconnect()` clears the delegate state.

#### createDelegateAuthorization

Authorizes a delegate to spend the payer's USDC up to `allowanceCap` (in **base units** — bigint, USDC has 6 decimals). Performs `approveToken(marketplace, cap)` **then** `authorizeDelegate(delegate, true)`. Signed by the bridge-payer (sub-account).

```typescript
await sdk.getPaymentManager().createDelegateAuthorization({
  delegate: string,
  allowanceCap: bigint,        // e.g. 50_000_000n = 50 USDC
  token?: string,              // defaults to the chain's USDC
  chainId?: number,
}): Promise<{ approveTxHash: string; authorizeTxHash: string }>
```

Throws `DELEGATE_USDC_REQUIRED` for a zero/native token (no `ZeroAddress` fallback).

#### getDelegateAuthorization

Reads whether `delegate` is authorized for `payer` and the live remaining allowance (the authoritative on-chain cap).

```typescript
await sdk.getPaymentManager().getDelegateAuthorization({
  payer: string,
  delegate: string,
  token?: string,
  chainId?: number,
}): Promise<{ authorized: boolean; remaining: bigint }>   // remaining = USDC base units
```

#### revokeDelegate

Revokes a delegate by bundling **both** on-chain actions so the UI cannot half-revoke: `authorizeDelegate(delegate, false)` **then** `approveToken(marketplace, 0n)`. Because it operates on the bridge-payer sub-account, zeroing its allowance never touches chat's `allowance[primary][marketplace]`.

```typescript
await sdk.getPaymentManager().revokeDelegate({
  delegate: string,
  token?: string,
  chainId?: number,
}): Promise<{ revokeTxHash: string; approveTxHash: string }>
```

If the `approve(0)` leg fails after deauthorization, throws `SDKError` `DELEGATE_REVOKE_INCOMPLETE` carrying the `revokeTxHash` in `details`.

#### setDelegatePayer / getDelegatePayer (PaymentManager)

```typescript
sdk.getPaymentManager().setDelegatePayer(payer: string): void   // enter delegate mode
sdk.getPaymentManager().getDelegatePayer(): string | undefined
```

#### Delegate session pre-flight & error codes

When `delegatePayer` is set, `createSessionJob` (used by `startSession`) takes a delegate branch that pre-checks **before** any chain write and maps contract reverts to typed `SDKError` codes:

| Code | Cause |
|------|-------|
| `DELEGATE_USDC_REQUIRED` | zero/native `paymentToken`, or contract `ERC20Only` revert |
| `DELEGATE_NOT_AUTHORIZED` | delegate not authorized for payer, or contract `NotDelegate` revert |
| `DELEGATE_ALLOWANCE_INSUFFICIENT` | remaining allowance < session amount (`details` has `remaining`/`needed`) |
| `DELEGATE_BALANCE_INSUFFICIENT` | payer USDC balance < session amount |
| `DELEGATE_BAD_PARAMS` | contract `BadDelegateParams` revert |
| `DELEGATE_SIGNER_MISSING` / `DELEGATE_PAYER_MISSING` | `authenticateAsDelegate` validation |
| `DELEGATE_REVOKE_INCOMPLETE` | `revokeDelegate`'s `approve(0)` leg failed |

#### Minimal flow

```typescript
// UI (signed by the bridge sub-account = payer):
await sdk.getPaymentManager().createDelegateAuthorization({ delegate: delegateAddress, allowanceCap: 50_000_000n });

// Daemon (delegate hot EOA):
await sdk.authenticateAsDelegate({ signer: delegateWallet, payer: subAccountAddress });
const { sessionId } = await (await sdk.getSessionManager()).startSession({ /* USDC paymentToken */ });
// … run prompts … then end the session; the HOST settles on disconnect.

// Revoke when done:
await sdk.getPaymentManager().revokeDelegate({ delegate: delegateAddress });
```

### V2 Direct Payment Delegation (February 2026)

These contract-level methods (on the JobMarketplace wrapper) back the [Delegate-Pays Authorization](#delegate-pays-authorization-sdk-level-sdk-core-1210) API above. Use the SDK-level API for app code; reach for these only for low-level/CLI use.

#### authorizeDelegate

Authorizes or revokes a delegate address for session creation on behalf of payer.

```typescript
async authorizeDelegate(delegate: string, authorized: boolean): Promise<string>
```

#### isDelegateAuthorized

Checks if a delegate is authorized for a payer.

```typescript
async isDelegateAuthorized(payer: string, delegate: string): Promise<boolean>
```

#### createSessionForModelAsDelegate

Creates a session as delegate for a payer (model-specific).

```typescript
async createSessionForModelAsDelegate(
  payer: string,
  modelId: string,
  host: string,
  paymentToken: string,
  amount: bigint,
  pricePerToken: bigint,
  maxDuration: number,
  proofInterval: number,
  proofTimeoutWindow: number
): Promise<SessionResult>
```

#### getMinTokensFee

Gets the minimum token fee for early cancellation.

```typescript
async getMinTokensFee(): Promise<bigint>
```

## Services

### ProofVerifier

Verifies cryptographic proofs.

```typescript
const proofVerifier = new ProofVerifier();
```

#### verifyCheckpointProof

Verifies a checkpoint proof.

```typescript
async verifyCheckpointProof(
  proof: string,
  expectedData: {
    sessionId: bigint;
    checkpointNumber: number;
    tokensUsed: number;
  }
): Promise<boolean>
```

#### generateProof

Generates a proof for checkpoint.

```typescript
async generateProof(
  data: {
    sessionId: bigint;
    checkpointNumber: number;
    tokensUsed: number;
    timestamp: number;
  }
): Promise<string>
```

### EnvironmentDetector

Detects runtime environment capabilities.

```typescript
import { EnvironmentDetector } from '@fabstir/sdk-core';

const detector = new EnvironmentDetector();
const capabilities = detector.getCapabilities();

if (capabilities.hasP2P) {
  // P2P features available
}
if (capabilities.hasWebSockets) {
  // WebSocket features available
}
```

### HostSelectionService

Provides intelligent host selection with weighted scoring algorithm.

```typescript
import { HostSelectionService, HostSelectionMode } from '@fabstir/sdk-core';

const hostSelectionService = new HostSelectionService();
hostSelectionService.setHostManager(sdk.getHostManager());
```

#### selectHostForModel

Select the best host for a model based on user preferences.

```typescript
async selectHostForModel(
  modelId: string,
  mode: HostSelectionMode,
  preferredHostAddress?: string,
  excludeAddresses?: readonly string[]   // 1.39.10
): Promise<HostInfo | null>
```

**Parameters:**
- `modelId` - Model ID to find hosts for
- `mode` - Selection mode (AUTO, CHEAPEST, RELIABLE, FASTEST, SPECIFIC)
- `preferredHostAddress` - Required for SPECIFIC mode
- `excludeAddresses` - Hosts to leave out, compared case-insensitively (startSession passes the ones that did not
  answer its health probe). In SPECIFIC mode an excluded preferred host gives `null`.

**Returns:**
- `HostInfo` if a host is found
- `null` if no hosts available (for non-SPECIFIC modes)

**Throws:**
- `Error` for SPECIFIC mode when host unavailable or doesn't support model

**Example:**
```typescript
// Auto mode - weighted random selection
const host = await hostSelectionService.selectHostForModel(
  modelId,
  HostSelectionMode.AUTO
);

// Cheapest mode - prioritize low price
const cheapHost = await hostSelectionService.selectHostForModel(
  modelId,
  HostSelectionMode.CHEAPEST
);

// Specific mode - use preferred host (throws if unavailable)
const specificHost = await hostSelectionService.selectHostForModel(
  modelId,
  HostSelectionMode.SPECIFIC,
  '0x1234...'
);
```

#### getRankedHostsForModel

Get all hosts for a model with scores and ranking.

```typescript
async getRankedHostsForModel(
  modelId: string,
  mode: HostSelectionMode,
  limit?: number
): Promise<RankedHost[]>
```

**Parameters:**
- `modelId` - Model ID to find hosts for
- `mode` - Selection mode for scoring weights
- `limit` - Maximum hosts to return (default: 10)

**Returns:**
```typescript
interface RankedHost {
  host: HostInfo;
  score: number;          // 0-1 composite score
  factors: {
    stakeScore: number;   // 0-1 (higher stake = higher score)
    priceScore: number;   // 0-1 (lower price = higher score)
    uptimeScore: number;  // 0-1 (placeholder: 0.95)
    latencyScore: number; // 0-1 (placeholder: 0.9)
  };
}
```

**Example:**
```typescript
// Get top 5 hosts ranked for cheapest mode
const rankedHosts = await hostSelectionService.getRankedHostsForModel(
  modelId,
  HostSelectionMode.CHEAPEST,
  5
);

// Display options to user
rankedHosts.forEach((rh, i) => {
  console.log(`${i + 1}. ${rh.host.address}`);
  console.log(`   Score: ${(rh.score * 100).toFixed(1)}%`);
  console.log(`   Price: ${rh.host.minPricePerTokenStable}`);
  console.log(`   Stake: ${rh.host.stake}`);
});
```

#### calculateHostScore

Calculate a host's score for a given mode.

```typescript
calculateHostScore(host: HostInfo, mode: HostSelectionMode): number
```

**Weighted Scoring Algorithm:**

| Mode | Stake | Price | Uptime | Latency |
|------|-------|-------|--------|---------|
| AUTO | 35% | 30% | 20% | 15% |
| CHEAPEST | 15% | 70% | 10% | 5% |
| RELIABLE | 50% | 5% | 40% | 5% |
| FASTEST | 10% | 20% | 10% | 60% |

**Note:** Uptime (95%) and latency (0.9) are placeholder values until metrics system is implemented.

**Example:**
```typescript
const host = await hostManager.getHostInfo('0x1234...');
const autoScore = hostSelectionService.calculateHostScore(host, HostSelectionMode.AUTO);
const cheapScore = hostSelectionService.calculateHostScore(host, HostSelectionMode.CHEAPEST);

console.log(`Auto score: ${(autoScore * 100).toFixed(1)}%`);
console.log(`Cheap score: ${(cheapScore * 100).toFixed(1)}%`);
```

## Error Handling

The SDK uses typed errors with specific codes.

### Error Codes

```typescript
enum SDKErrorCode {
  // Authentication
  AUTH_FAILED = 'AUTH_FAILED',
  AUTH_REQUIRED = 'AUTH_REQUIRED',
  INVALID_SIGNER = 'INVALID_SIGNER',

  // Managers
  MANAGER_NOT_INITIALIZED = 'MANAGER_NOT_INITIALIZED',
  MANAGER_NOT_AUTHENTICATED = 'MANAGER_NOT_AUTHENTICATED',

  // Transactions
  INSUFFICIENT_BALANCE = 'INSUFFICIENT_BALANCE',
  TRANSACTION_FAILED = 'TRANSACTION_FAILED',
  APPROVAL_FAILED = 'APPROVAL_FAILED',

  // Sessions
  SESSION_NOT_FOUND = 'SESSION_NOT_FOUND',
  SESSION_EXPIRED = 'SESSION_EXPIRED',
  INVALID_SESSION_STATE = 'INVALID_SESSION_STATE',

  // Models
  MODEL_NOT_APPROVED = 'MODEL_NOT_APPROVED',
  MODEL_VALIDATION_FAILED = 'MODEL_VALIDATION_FAILED',
  INVALID_MODEL_HASH = 'INVALID_MODEL_HASH',

  // Storage
  STORAGE_ERROR = 'STORAGE_ERROR',
  S5_CONNECTION_FAILED = 'S5_CONNECTION_FAILED',
  STORAGE_NOT_INITIALIZED = 'STORAGE_NOT_INITIALIZED',
  INVALID_SETTINGS = 'INVALID_SETTINGS',
  INVALID_SETTINGS_STRUCTURE = 'INVALID_SETTINGS_STRUCTURE',
  STORAGE_SAVE_ERROR = 'STORAGE_SAVE_ERROR',
  STORAGE_LOAD_ERROR = 'STORAGE_LOAD_ERROR',
  STORAGE_UPDATE_ERROR = 'STORAGE_UPDATE_ERROR',
  STORAGE_CLEAR_ERROR = 'STORAGE_CLEAR_ERROR',

  // WebSocket
  WEBSOCKET_CONNECTION_FAILED = 'WEBSOCKET_CONNECTION_FAILED',
  WEBSOCKET_MESSAGE_FAILED = 'WEBSOCKET_MESSAGE_FAILED',
  SESSION_KEY_INVALIDATED = 'SESSION_KEY_INVALIDATED', // Connection replaced mid-request; key void. retryable: true — resend the prompt (1.38.2+)

  // Proofs
  INVALID_PROOF = 'INVALID_PROOF',
  PROOF_VERIFICATION_FAILED = 'PROOF_VERIFICATION_FAILED',

  // Client Manager
  CLIENT_MANAGER_ERROR = 'CLIENT_MANAGER_ERROR',
  HOST_NOT_FOUND = 'HOST_NOT_FOUND',
  HOST_SELECTION_FAILED = 'HOST_SELECTION_FAILED',

  // Configuration
  INVALID_CONFIGURATION = 'INVALID_CONFIGURATION',
  MISSING_CONTRACT_ADDRESS = 'MISSING_CONTRACT_ADDRESS',

  // Multi-chain
  UNSUPPORTED_CHAIN = 'UNSUPPORTED_CHAIN',
  CHAIN_MISMATCH = 'CHAIN_MISMATCH',
  INSUFFICIENT_DEPOSIT = 'INSUFFICIENT_DEPOSIT',
  NODE_CHAIN_MISMATCH = 'NODE_CHAIN_MISMATCH',
  DEPOSIT_ACCOUNT_UNAVAILABLE = 'DEPOSIT_ACCOUNT_UNAVAILABLE',
  READ_WRITE_CHAIN_MISMATCH = 'READ_WRITE_CHAIN_MISMATCH', // rpcUrl reads on one chain, wallet signing on another (1.38.1+)
  RPC_CHAIN_MISMATCH = 'RPC_CHAIN_MISMATCH',   // rpcUrl serves another chain than chainId — checked once at sign-in (1.39.1+)

  // Transcoding
  CAPACITY_FULL = 'CAPACITY_FULL',             // Host transcode queue full (HTTP 429, retryable)
  TRANSCODE_FAILED = 'TRANSCODE_FAILED',       // Transcode operation failed
  TRANSCODE_TIMEOUT = 'TRANSCODE_TIMEOUT',     // Transcode timed out (retryable)
  SIDECAR_DISCONNECTED = 'SIDECAR_DISCONNECTED', // Transcoder sidecar not connected
  NO_AVAILABLE_HOSTS = 'NO_AVAILABLE_HOSTS',   // All hosts exhausted during load balancing

  // Moderation holds — the node refused to complete the job and sent NO completion frame.
  // None are retryable: there is no automatic retry anywhere in the stack, so a load balancer
  // never re-hosts a held job. A user-initiated resubmission is a new job and is legal;
  // publishing a held job never is.
  CONTENT_BLOCKED = 'CONTENT_BLOCKED',         // Matched a block rule — terminal for this job
  CONTENT_FLAGGED = 'CONTENT_FLAGGED',         // Held for human review; decision arrives out of band
  MODERATION_UNAVAILABLE = 'MODERATION_UNAVAILABLE' // No verdict recorded — infra state, still not publishable
}
```

### Moderation verdicts on a completed transcode

A completed `TranscodeResult` may carry the node's moderation verdict:

```typescript
interface TranscodeModerationStatus {
  verdict: 'cleared' | 'blocked' | 'flagged' | (string & {});
  reason?: string;   // category/rule id only — never content, never hashes. OPAQUE: never branch on it
}

const result = await handle.result;
result.moderation;   // TranscodeModerationStatus | undefined
```

`assembleHlsContentMetadata` and `assembleContentMetadata` copy the field onto the metadata they
return, so a verdict survives to whatever you persist.

Since 1.38 the canonical home of this surface is job-neutral: `JobModerationVerdict`,
`JobModerationStatus`, `isJobModerationStatus`, `cloneJobModerationStatus`, and the terminal
hold-code union `ModerationHoldCode` (`CONTENT_BLOCKED` | `CONTENT_FLAGGED` |
`MODERATION_UNAVAILABLE`, derived from the exported `MODERATION_HOLD_CODES` const — the
runtime list to iterate) are exported from the entry, and the `Transcode…` names above are
aliases of them — same types, same runtime functions, every existing import path unchanged.
New job kinds (training is next) consume the `Job…` names and never import transcode types.
Relatedly, `JobType.MODEL_TRAINING = 6` is reserved (SDK-side discriminator only — the
contract keys on `bytes32` model ids); no behaviour attaches until the training interface
design lands.

Four rules, none of them optional:

1. **It is the node's assertion, carried verbatim.** The SDK neither verifies nor acts on it.
   Its presence is **not** permission to publish.
2. **Absence means "not moderated", never "clean".** The field is omitted entirely — no key at
   all — when the node recorded no verdict. Test for the key, not for a falsy value.
3. **Only `'cleared'` releases.** An unrecognised future verdict string arrives **unchanged**, so
   `verdict === 'cleared'` is the only safe release test. A truthiness check or `!== 'blocked'`
   would release an unknown verdict — which is why the type is deliberately open (`string & {}`)
   rather than a closed union: the compiler will not let you "prove" that excluding the other
   values leaves `'cleared'`.
4. **On the assembled metadata it is a display record, not evidence.** S5 metadata is
   user-sovereign (the owner can strip it) and point-in-time (it never updates). The
   authoritative record is node-side.

### Multi-Chain Error Types

```typescript
class UnsupportedChainError extends Error {
  constructor(chainId: number, supportedChains: number[]);
}

class ChainMismatchError extends Error {
  constructor(expected: number, actual: number, operation: string);
}

class InsufficientDepositError extends Error {
  constructor(required: string, available: string, chainId: number);
}

class NodeChainMismatchError extends Error {
  constructor(nodeChainId: number, sdkChainId: number);
}

class ContextLimitError extends Error {
  readonly code: 'TOKEN_LIMIT_EXCEEDED';
  readonly promptTokens: number;
  readonly contextWindowSize: number;
  readonly excess: number;  // promptTokens - contextWindowSize
  constructor(message: string, promptTokens: number, contextWindowSize: number);
}
```

### Context Limit Error Handling

When the prompt exceeds the model's context window, the node returns `TOKEN_LIMIT_EXCEEDED` and the SDK throws `ContextLimitError`. The `excess` field tells the UI how many tokens to trim.

```typescript
import { ContextLimitError } from '@fabstir/sdk-core';

try {
  await sessionManager.sendPromptStreaming(sessionId, prompt, onToken, opts);
} catch (err) {
  if (err instanceof ContextLimitError) {
    console.log(`Over limit by ${err.excess} tokens`);
    const trimmed = trimOldestMessages(messages, err.excess);
    await sessionManager.sendPromptStreaming(sessionId, buildPrompt(trimmed), onToken, opts);
  } else throw err;
}
```

### Error Handling Example

```typescript
try {
  await sdk.authenticate(privateKey);
  const sessionManager = sdk.getSessionManager();

  const { sessionId } = await sessionManager.startSession(
    modelId,
    provider,
    config
  );
} catch (error) {
  switch (error.code) {
    case SDKErrorCode.AUTH_FAILED:
      console.error('Authentication failed:', error.message);
      break;
    case SDKErrorCode.INSUFFICIENT_BALANCE:
      console.error('Insufficient USDC balance');
      break;
    case SDKErrorCode.MODEL_NOT_APPROVED:
      console.error('Model not approved for use');
      break;
    default:
      console.error('Unexpected error:', error);
  }
}
```

## Types and Interfaces

### Core Types

```typescript
// SDK Configuration
interface FabstirSDKCoreConfig {
  rpcUrl?: string;
  chainId?: number;
  contractAddresses?: ContractAddresses;
  s5Config?: S5Config;
}

// Session Management
interface SessionConfig {
  depositAmount: string;  // USDC amount as decimal string
  pricePerToken: number;  // Price per token in smallest units
  duration: number;       // Session duration in seconds
  proofInterval: number;  // Checkpoint interval in tokens
  proofTimeoutWindow?: number; // Proof timeout window (60-3600 seconds, default: 300)
}

interface SessionJob {
  id: bigint;
  jobId: bigint;
  client: string;
  provider: string;
  model: string;
  depositAmount: bigint;
  pricePerToken: bigint;
  tokensUsed: bigint;
  status: 'active' | 'completed' | 'failed';
  startTime: bigint;
  endTime?: bigint;
  checkpoints: CheckpointProof[];
}

interface CheckpointProof {
  checkpointNumber: number;
  tokensUsed: number;
  proofData: string;
  timestamp: number;
}

// Model Governance
interface ModelInfo {
  id: string;
  huggingfaceRepo: string;
  fileName: string;
  modelHash: string;
  size: bigint;
  approved: boolean;
  metadata?: ModelMetadata;
}

interface ModelSpec {
  huggingfaceRepo: string;
  fileName: string;
  modelHash: string;
}

interface ModelValidation {
  isValid: boolean;
  isApproved: boolean;
  hashMatches?: boolean;
  errors: string[];
}

// Host Management
interface HostInfo {
  address: string;
  metadata: HostMetadata;
  supportedModels: string[];
  isActive: boolean;
  stake: bigint;
  reputation: number;
  apiUrl?: string;
}

interface HostMetadata {
  hardware: {
    gpu: string;
    vram: number;
    ram: number;
  };
  capabilities: string[];
  location: string;
  maxConcurrent: number;
  costPerToken: number;
}

// Document Types
type DocumentType = 'txt' | 'md' | 'html' | 'pdf' | 'docx' | 'png' | 'jpeg' | 'webp' | 'gif';

interface DocumentMetadata {
  id: string;
  name: string;
  type: DocumentType;
  size: number;
  uploadedAt: number;
  s5Path: string;
}

interface DocumentChunk {
  id: string;
  text: string;
  metadata: ChunkMetadata;
}

interface ChunkMetadata {
  documentId: string;
  documentName: string;
  documentType: DocumentType;
  index: number;
  startOffset: number;
  endOffset: number;
  tokenCount?: number;
}

interface ChunkResult {
  chunk: DocumentChunk;
  embedding: number[];  // 384-dimensional vector
}

// Image Processing Types (HostAdapter)
interface ImageProcessingResult {
  description: string;        // From /v1/describe-image (Florence-2)
  extractedText: string;      // From /v1/ocr (PaddleOCR)
  ocrConfidence: number;      // 0.0-1.0
  combinedText: string;       // Combined text for embedding
  processingTimeMs: number;
}

// Chat/Conversation Types
interface ChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: number;
  tokens?: number;
}

interface ConversationData {
  sessionId: string;
  messages: ChatMessage[];
  metadata: {
    model: string;
    provider: string;
    totalTokens: number;
    totalCost: number;
  };
}
```

## Usage Examples

### Complete USDC Payment Flow with Context Preservation

This example shows the complete flow with popup-free transactions using Base Account Kit:

```typescript
import { FabstirSDKCore, ensureSubAccount, createSubAccountSigner } from '@fabstir/sdk-core';
import { createBaseAccountSDK } from "@base-org/account";
import { ethers } from 'ethers';

async function chatWithContext() {
  // 1. Initialize SDK with ALL required contracts
  const sdk = new FabstirSDKCore({
    rpcUrl: process.env.NEXT_PUBLIC_RPC_URL_BASE_SEPOLIA!,
    contractAddresses: {
      // ALL 5 REQUIRED
      jobMarketplace: process.env.NEXT_PUBLIC_CONTRACT_JOB_MARKETPLACE!,
      nodeRegistry: process.env.NEXT_PUBLIC_CONTRACT_NODE_REGISTRY!,
      proofSystem: process.env.NEXT_PUBLIC_CONTRACT_PROOF_SYSTEM!,
      hostEarnings: process.env.NEXT_PUBLIC_CONTRACT_HOST_EARNINGS!,
      usdcToken: process.env.NEXT_PUBLIC_CONTRACT_USDC_TOKEN!
    }
  });

  // 2. Setup Base Account Kit for popup-free transactions
  const baseAccountSDK = createBaseAccountSDK({
    appName: "Fabstir Chat",
    appChainIds: [84532],
    subAccounts: {
      unstable_enableAutoSpendPermissions: true
    }
  });

  // 3. Authenticate user with passkey (one-time popup)
  const result = await baseAccountSDK.loginWithPasskey();
  const smartWallet = result.address;
  const baseProvider = result.provider;

  // 4. Create sub-account with spend permissions (SDK utility)
  const subAccountResult = await ensureSubAccount(
    baseProvider,
    smartWallet as `0x${string}`,
    {
      tokenAddress: process.env.NEXT_PUBLIC_CONTRACT_USDC_TOKEN!,
      tokenDecimals: 6,
      maxAllowance: "1000000",    // $1M max allowance
      periodDays: 365             // Valid for 1 year
    }
  );

  const subAccount = subAccountResult.address;
  console.log(subAccountResult.isExisting
    ? 'Using existing sub-account'
    : 'Created new sub-account');

  // 5. Create custom signer for popup-free transactions (SDK utility)
  const baseSigner = createSubAccountSigner({
    provider: baseProvider,
    subAccount: subAccount,
    primaryAccount: smartWallet,
    chainId: 84532
  });

  // 6. Authenticate SDK with custom signer
  await sdk.authenticate("signer", {
    signer: baseSigner,
  });

  // 7. Get managers
  const sessionManager = sdk.getSessionManager();
  const storageManager = await sdk.getStorageManager();
  const paymentManager = sdk.getPaymentManager();

  // 8. Check and approve USDC if needed (no popup!)
  const usdcAddress = process.env.NEXT_PUBLIC_CONTRACT_USDC_TOKEN!;
  const marketplaceAddress = sdk.contractManager.getAddress('jobMarketplace');

  const allowance = await paymentManager.checkAllowance(
    subAccount,
    marketplaceAddress,
    usdcAddress
  );

  const requiredAmount = ethers.parseUnits("10.0", 6);
  if (allowance < requiredAmount) {
    console.log('Approving USDC...');
    await paymentManager.approveToken(
      marketplaceAddress,
      requiredAmount,
      usdcAddress
    );
    console.log('USDC approved - no popup required!');
  }

  // 9. Start session with USDC payment (no popup!)
  const { sessionId } = await sessionManager.startSession(
    '0x0b75a2061e70e736924a30c0a327db7ab719402129f76f631adbd7b7a5a5bced',
    '0x4594F755F593B517Bb3194F4DeC20C48a3f04504',
    {
      depositAmount: "1.0",        // $1 USDC minimum deposit
      pricePerToken: 200,          // $0.20 per MILLION tokens (× PRICE_PRECISION=1000); cost = tokens × pricePerToken / 1000 (USDC base units, 6dp)
      duration: 3600,              // 1 hour timeout
      proofInterval: 100           // Checkpoint every 100 tokens
    }
  );

  console.log('Session started (no popup!):', sessionId.toString());

  // 10. Conversation with context preservation
  const conversation: ChatMessage[] = [];

  // First prompt
  let prompt = "What is the capital of France?";
  let response = await sessionManager.sendPrompt(sessionId, prompt);

  conversation.push(
    { role: 'user', content: prompt, timestamp: Date.now() },
    { role: 'assistant', content: response, timestamp: Date.now(), tokens: 15 }
  );

  // Second prompt with context
  const context = conversation.map(msg =>
    `${msg.role === 'user' ? 'User' : 'Assistant'}: ${msg.content}`
  ).join('\n');

  prompt = "Tell me more about that city";
  const fullPrompt = `${context}\nUser: ${prompt}\nAssistant:`;
  response = await sessionManager.sendPrompt(sessionId, fullPrompt);

  conversation.push(
    { role: 'user', content: prompt, timestamp: Date.now() },
    { role: 'assistant', content: response, timestamp: Date.now(), tokens: 95 }
  );

  // 11. Store conversation in S5
  const cid = await storageManager.storeConversation(
    sessionId.toString(),
    conversation
  );
  console.log('Conversation stored:', cid);

  // 12. Submit checkpoint proof
  const totalTokens = conversation.reduce((sum, msg) => sum + (msg.tokens || 0), 0);
  const checkpointProof = {
    checkpointNumber: 1,
    tokensUsed: totalTokens,
    proofData: '0x' + '00'.repeat(64), // 64-byte proof
    timestamp: Date.now()
  };

  await sessionManager.submitCheckpoint(sessionId, checkpointProof);

  // 13. Complete session (no popup!)
  const finalProof = '0x' + 'ff'.repeat(64);
  const txHash = await sessionManager.completeSession(
    sessionId,
    totalTokens,
    finalProof
  );

  console.log('Session completed (no popup!):', txHash);
}
```

**Key Benefits:**
- ✅ Only ONE popup for passkey authentication
- ✅ NO popups for approvals, deposits, or session operations
- ✅ Automatic spend permissions with configurable limits
- ✅ Sub-account reused across sessions
- ✅ Full SDK integration with custom signer

### Using ClientManager for Model and Host Selection

```typescript
async function selectOptimalHostForJob() {
  const sdk = new FabstirSDKCore(config);
  await sdk.authenticate(privateKey);

  const clientManager = sdk.getClientManager();
  const modelManager = sdk.getModelManager();

  // Find best host for a specific model
  const modelId = '0x0b75a2061e70e736924a30c0a327db7ab719402129f76f631adbd7b7a5a5bced';

  // Select host based on requirements
  const host = await clientManager.selectHostForModel(modelId, {
    maxCostPerToken: 250,
    requiredCapabilities: ['streaming'],
    minReputation: 75
  });

  if (!host) {
    throw new Error('No suitable host found for model');
  }

  // Estimate job cost
  const estimate = await clientManager.estimateJobCost(
    modelId,
    500, // Expected 500 tokens
    host.address
  );

  console.log(`Selected host: ${host.address}`);
  console.log(`Estimated cost: $${estimate.estimatedCost}`);
  console.log(`Price per token: ${estimate.pricePerToken}`);

  // Create inference job
  const result = await clientManager.createInferenceJob(
    { repo: 'CohereForAI/TinyVicuna-1B-32k-GGUF', fileName: 'tiny-vicuna-1b.q4_k_m.gguf' },
    host.address,
    {
      depositAmount: "1.0",
      pricePerToken: estimate.pricePerToken,
      duration: 3600,
      proofInterval: 100
    }
  );

  return result;
}
```

### Model Discovery and Validation

```typescript
async function discoverAndValidateModels() {
  const sdk = new FabstirSDKCore(config);
  await sdk.authenticate(privateKey);

  const modelManager = sdk.getModelManager();
  const hostManager = sdk.getHostManager();

  // 1. Get all approved models
  const approvedModels = await modelManager.getAllApprovedModels();
  console.log(`Found ${approvedModels.length} approved models`);

  // 2. Find a specific model
  const modelId = await modelManager.getModelId(
    'meta-llama/Llama-2-7b-hf',
    'model.safetensors'
  );

  // 3. Check if model is approved
  const isApproved = await modelManager.isModelApproved(modelId);
  if (!isApproved) {
    throw new Error('Model not approved for use');
  }

  // 4. Get model details
  const modelInfo = await modelManager.getModelDetails(modelId);
  console.log('Model info:', modelInfo);

  // 5. Find hosts supporting this model
  const hosts = await hostManager.findHostsForModel(modelId);
  console.log(`Found ${hosts.length} hosts supporting this model`);

  // 6. Select best host based on criteria
  const bestHost = hosts.reduce((best, host) => {
    if (!best || host.metadata.costPerToken < best.metadata.costPerToken) {
      return host;
    }
    return best;
  }, hosts[0]);

  console.log('Selected host:', bestHost.address);
  console.log('Cost per token:', bestHost.metadata.costPerToken);
  console.log('Hardware:', bestHost.metadata.hardware);

  return { modelId, hostAddress: bestHost.address };
}
```

### Streaming Responses with WebSocket

```typescript
async function streamingChat() {
  const sdk = new FabstirSDKCore();
  await sdk.authenticate(privateKey);

  const sessionManager = sdk.getSessionManager();

  // Start session
  const { sessionId } = await sessionManager.startSession(
    modelId,
    providerAddress,
    config
  );

  // Send prompt with streaming
  const response = await sessionManager.sendPromptStreaming(
    sessionId,
    "Write a story about a robot",
    (token) => {
      // Handle each token as it arrives
      process.stdout.write(token);
    }
  );

  console.log('\n\nStreaming complete!');
  console.log('Total response length:', response.length);
}
```

### Host Registration with Models

```typescript
async function registerAsHost() {
  const sdk = new FabstirSDKCore();
  await sdk.authenticate(hostPrivateKey);

  const hostManager = sdk.getHostManager();
  const modelManager = sdk.getModelManager();

  // Define supported models
  const supportedModels: ModelSpec[] = [
    {
      huggingfaceRepo: 'meta-llama/Llama-2-7b-hf',
      fileName: 'model.safetensors',
      modelHash: '0x...'
    },
    {
      huggingfaceRepo: 'mistralai/Mistral-7B-v0.1',
      fileName: 'model.safetensors',
      modelHash: '0x...'
    }
  ];

  // Validate models are approved
  for (const model of supportedModels) {
    const validation = await modelManager.validateModel(model);
    if (!validation.isApproved) {
      throw new Error(`Model not approved: ${model.huggingfaceRepo}`);
    }
  }

  // Register host with models
  const txHash = await hostManager.registerHostWithModels({
    metadata: {
      hardware: {
        gpu: 'NVIDIA RTX 4090',
        vram: 24,
        ram: 64
      },
      capabilities: ['streaming', 'batch', 'context-8k'],
      location: 'us-east',
      maxConcurrent: 5,
      costPerToken: 150 // 150 units per token
    },
    supportedModels,
    stake: '100', // 100 FAB tokens
    apiUrl: 'https://my-llm-node.example.com'
  });

  console.log('Host registered:', txHash);

  // Update API URL if needed
  await hostManager.updateApiUrl('https://new-api.example.com');

  // Check earnings
  const status = await hostManager.getHostStatus(hostAddress);
  console.log('Earnings:', status.earnings);

  // Withdraw earnings
  if (parseFloat(status.earnings) > 0) {
    const withdrawTx = await hostManager.withdrawEarnings(USDC_ADDRESS);
    console.log('Earnings withdrawn:', withdrawTx);
  }
}
```

### Error Recovery and Retry Logic

```typescript
async function robustSession() {
  const sdk = new FabstirSDKCore();
  const maxRetries = 3;

  // Authenticate with retry
  for (let i = 0; i < maxRetries; i++) {
    try {
      await sdk.authenticate(privateKey);
      break;
    } catch (error) {
      if (i === maxRetries - 1) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000 * (i + 1)));
    }
  }

  const sessionManager = sdk.getSessionManager();
  let sessionId: bigint;

  // Start session with proper error handling
  try {
    const result = await sessionManager.startSession(
      modelId,
      providerAddress,
      config
    );
    sessionId = result.sessionId;
  } catch (error) {
    if (error.code === SDKErrorCode.INSUFFICIENT_BALANCE) {
      // Handle insufficient balance
      console.error('Please fund your account with USDC');
      return;
    }
    if (error.code === SDKErrorCode.MODEL_NOT_APPROVED) {
      // Try alternative model
      const alternativeModel = await findAlternativeModel();
      const result = await sessionManager.startSession(
        alternativeModel,
        providerAddress,
        config
      );
      sessionId = result.sessionId;
    } else {
      throw error;
    }
  }

  // Send prompts with retry on WebSocket failures
  for (let i = 0; i < maxRetries; i++) {
    try {
      const response = await sessionManager.sendPrompt(
        sessionId,
        "Hello, how are you?"
      );
      console.log('Response:', response);
      break;
    } catch (error) {
      if (error.code === SDKErrorCode.WEBSOCKET_CONNECTION_FAILED && i < maxRetries - 1) {
        // Wait and retry
        await new Promise(resolve => setTimeout(resolve, 2000));
        continue;
      }
      throw error;
    }
  }
}
```

## Constants

```typescript
// Network Configuration
export const BASE_SEPOLIA_CHAIN_ID = 84532;
export const BASE_SEPOLIA_CHAIN_HEX = "0x14a34";

// Payment Configuration
export const MIN_USDC_DEPOSIT = "1";           // $1 minimum (reduced from $2)
export const DEFAULT_PRICE_PER_TOKEN = 200;    // 200 units per token
export const DEFAULT_SESSION_DURATION = 3600;  // 1 hour
export const DEFAULT_PROOF_INTERVAL = 1000;    // 1000 tokens (production default, balances security and gas costs)

// Proof Requirements
export const MIN_PROOF_LENGTH = 64;            // 64 bytes minimum
export const PROOF_VERIFICATION_GAS = 200000;  // Gas for proof verification

// Rate Limiting
export const TOKEN_GENERATION_RATE = 10;       // 10 tokens per second
export const TOKEN_BURST_MULTIPLIER = 2;       // 2x burst allowed

// Payment Distribution (from smart contracts)
export const HOST_PAYMENT_PERCENTAGE = 90;     // 90% to host
export const TREASURY_FEE_PERCENTAGE = 10;     // 10% to treasury

// WebSocket Configuration
export const WS_RECONNECT_INTERVAL = 5000;     // 5 seconds
export const WS_MAX_RECONNECT_ATTEMPTS = 5;
export const WS_HEARTBEAT_INTERVAL = 30000;    // 30 seconds

// S5 Storage Configuration
export const DEFAULT_S5_PORTAL = 'wss://z2DcjTLqfj6PTMsDbFfgtuHtYmrKeibFTkvqY8QZeyR3YmE@s5.platformlessai.ai/s5/p2p';
export const S5_UPLOAD_TIMEOUT = 60000;        // 60 seconds
export const S5_DOWNLOAD_TIMEOUT = 30000;      // 30 seconds
```

## Troubleshooting

## Multi-Chain Usage Examples

### Multi-Chain Initialization

```typescript
import { FabstirSDKCore, EOAProvider, WalletProviderFactory } from '@fabstir/sdk-core';
import { ChainId } from '@fabstir/sdk-core/types';

// Initialize SDK with specific chain
// Contract addresses from ChainRegistry (populated from .env.test)
const chain = ChainRegistry.getChain(ChainId.BASE_SEPOLIA);
const sdk = new FabstirSDKCore({
  rpcUrl: process.env.RPC_URL_BASE_SEPOLIA!,
  chainId: ChainId.BASE_SEPOLIA, // 84532
  contractAddresses: {
    jobMarketplace: chain.contracts.jobMarketplace,
    nodeRegistry: chain.contracts.nodeRegistry,
    proofSystem: chain.contracts.proofSystem,
    hostEarnings: chain.contracts.hostEarnings,
    usdcToken: chain.contracts.usdcToken,
    fabToken: chain.contracts.fabToken,
    modelRegistry: chain.contracts.modelRegistry
  }
});

// Initialize with wallet provider
const provider = new EOAProvider(window.ethereum);
await sdk.initialize(provider);
await sdk.authenticate('privatekey', { privateKey: process.env.PRIVATE_KEY });
```

### Chain Switching Example

```typescript
// Start on Base Sepolia
console.log('Current chain:', sdk.getCurrentChainId()); // 84532

// Create a session on Base Sepolia
const sessionManager = sdk.getSessionManager();
const baseSession = await sessionManager.startSession(
  modelId,
  hostAddress,
  {
    chainId: ChainId.BASE_SEPOLIA,
    depositAmount: "0.001", // ETH
    pricePerToken: 200,
    duration: 3600,
    proofInterval: 100
  }
);

// Switch to opBNB testnet
await sdk.switchChain(ChainId.OPBNB_TESTNET); // 5611
console.log('Switched to:', sdk.getCurrentChain().name); // "opBNB Testnet"

// Create a session on opBNB
const opbnbSession = await sessionManager.startSession(
  modelId,
  hostAddress,
  {
    chainId: ChainId.OPBNB_TESTNET,
    depositAmount: "0.002", // BNB
    pricePerToken: 200,
    duration: 3600,
    proofInterval: 100
  }
);
```

### Deposit Flow on Multiple Chains

```typescript
// Deposit ETH on Base Sepolia
const paymentManager = sdk.getPaymentManager();

// Check minimum deposit for Base Sepolia
const baseChain = sdk.getCurrentChain();
console.log('Min deposit:', baseChain.minDeposit); // 0.0002 ETH

// Deposit ETH
const ethTx = await paymentManager.depositNative("0.001");
await ethTx.wait(3);

// Check balance
let balance = await paymentManager.getDepositBalance();
console.log('ETH deposited:', balance.native);

// Switch to opBNB and deposit BNB
await sdk.switchChain(ChainId.OPBNB_TESTNET);

const opbnbChain = sdk.getCurrentChain();
console.log('Min deposit:', opbnbChain.minDeposit); // 0.001 BNB

// Deposit BNB
const bnbTx = await paymentManager.depositNative("0.002");
await bnbTx.wait(3);

balance = await paymentManager.getDepositBalance();
console.log('BNB deposited:', balance.native);
```

### Chain-Aware Node Discovery

```typescript
const clientManager = sdk.getClientManager();

// Discover nodes for Base Sepolia
const baseNodes = await clientManager.discoverNodes(ChainId.BASE_SEPOLIA);
console.log('Base Sepolia nodes:', baseNodes.length);

// Check if a node supports specific chain
const nodeChains = await clientManager.getNodeChains('http://node1.base');
if (nodeChains.includes(ChainId.BASE_SEPOLIA)) {
  console.log('Node supports Base Sepolia');
}

// Discover nodes for opBNB
const opbnbNodes = await clientManager.discoverNodes(ChainId.OPBNB_TESTNET);
console.log('opBNB nodes:', opbnbNodes.length);
```

### Error Handling for Multi-Chain

```typescript
import { UnsupportedChainError, ChainMismatchError } from '@fabstir/sdk-core/errors';

try {
  // Try to switch to unsupported chain
  await sdk.switchChain(999999);
} catch (error) {
  if (error instanceof UnsupportedChainError) {
    console.error('Chain not supported:', error.chainId);
    console.log('Supported chains:', error.supportedChains);
  }
}

try {
  // Try to create session on wrong chain
  await sessionManager.startSession(modelId, hostAddress, {
    chainId: ChainId.BASE_SEPOLIA,
    // ... config
  });
} catch (error) {
  if (error instanceof ChainMismatchError) {
    console.error(`Expected chain ${error.expected}, got ${error.actual}`);
  }
}
```

### Cross-Chain Session Management

```typescript
// Track sessions across chains
const sessions = new Map();

// Create session on Base Sepolia
await sdk.switchChain(ChainId.BASE_SEPOLIA);
const baseSessionId = await sessionManager.startSession(modelId, host, {
  chainId: ChainId.BASE_SEPOLIA,
  depositAmount: "0.001",
  pricePerToken: 200,
  duration: 3600,
  proofInterval: 100
});
sessions.set(ChainId.BASE_SEPOLIA, baseSessionId);

// Create session on opBNB
await sdk.switchChain(ChainId.OPBNB_TESTNET);
const opbnbSessionId = await sessionManager.startSession(modelId, host, {
  chainId: ChainId.OPBNB_TESTNET,
  depositAmount: "0.002",
  pricePerToken: 200,
  duration: 3600,
  proofInterval: 100
});
sessions.set(ChainId.OPBNB_TESTNET, opbnbSessionId);

// Resume session on specific chain
await sdk.switchChain(ChainId.BASE_SEPOLIA);
const baseSession = await sessionManager.resumeSession(
  sessions.get(ChainId.BASE_SEPOLIA)
);
```

### Common Issues

#### 1. "chainId must be a hex encoded integer"
**Solution:** Use `CHAIN_HEX = "0x14a34"` instead of decimal chain ID in wallet_sendCalls.

#### 2. "Insufficient USDC balance"
**Solution:**
- Check sub-account balance, not primary account
- Ensure $2 minimum deposit amount
- Fund sub-account from primary account if needed

#### 3. "Invalid proof" error
**Solution:**
- Ensure proof is minimum 64 bytes
- Use proper proof format: `'0x' + '00'.repeat(64)`
- Wait for token accumulation before submitting proof

#### 4. WebSocket connection failures
**Solution:**
- Check if host API URL is accessible
- Verify WebSocket endpoint format (ws:// or wss://)
- Implement retry logic with exponential backoff

#### 5. Model not approved
**Solution:**
- Use `modelManager.getAllApprovedModels()` to find approved models
- Verify model hash matches registry
- Contact governance for model approval

#### 6. Transaction timeout
**Solution:**
- Use `tx.wait(3)` for proper confirmations
- Don't use arbitrary setTimeout delays
- Check network congestion and gas prices

### Browser vs Node.js Differences

| Feature | Browser | Node.js |
|---------|---------|---------|
| P2P Networking | ❌ Not available | ✅ Full libp2p support |
| WebSocket | ✅ Native support | ✅ With ws package |
| S5 Storage | ✅ With IndexedDB | ✅ With polyfill |
| Crypto operations | ✅ Web Crypto API | ✅ Node crypto |
| File system | ❌ Not available | ✅ Full access |

### Debug Mode

Enable debug logging:

```typescript
const sdk = new FabstirSDKCore({
  debug: true,
  logLevel: 'verbose'
});

// Or set environment variable
process.env.FABSTIR_SDK_DEBUG = 'true';
```

## Gas Payment Responsibilities

Understanding who pays gas fees in the Fabstir marketplace:

### Payment Model

| Operation | Who Pays | Estimated Gas | Description |
|-----------|----------|---------------|-------------|
| Session Creation | User | ~200,000 gas | Initial session setup and deposit |
| Checkpoint Proofs | Host | ~30,000 gas each | Every `proofInterval` tokens |
| Session Completion | User | ~100,000 gas | Final settlement and refunds |
| Abandoned Session Claim | Host | ~100,000 gas | After 24 hour timeout |

### Economic Implications

1. **User Incentive Issue**: Users may abandon sessions to avoid paying completion gas
2. **Host Cost Consideration**: Hosts must factor checkpoint gas costs into pricing
3. **Future Solutions**: Exploring gasless completion via account abstraction

### Payment Distribution

Based on treasury configuration (.env.test):
- **Host**: 90% of payment (HOST_EARNINGS_PERCENTAGE)
- **Treasury**: 10% of payment (TREASURY_FEE_PERCENTAGE)
- **User**: Refund of unused deposit

## Multi-Agent Orchestration (`@fabstir/orchestrator`)

The orchestrator package coordinates multiple SDK sessions for complex, multi-step tasks using LLM-driven planning.

### Installation

```bash
pnpm add @fabstir/orchestrator
```

### OrchestratorManager

The main entry point for multi-agent orchestration.

```typescript
import { OrchestratorManager } from '@fabstir/orchestrator';

const orchestrator = new OrchestratorManager({
  sdk,                          // FabstirSDKCore instance
  chainId: 84532,               // Base Sepolia
  privateKey: '0x...',          // Or use signer for Account Kit
  models: {
    fast: 'fast-model',         // For simple analysis tasks
    deep: 'deep-model',        // For reasoning/synthesis
    planning: 'deep-model',    // For task decomposition
  },
  maxConcurrentSessions: 3,
  budget: {
    maxDepositPerSubTask: '0.003',
    maxTotalDeposit: '0.01',
    maxSubTasks: 5,
  },
});

const result = await orchestrator.run('Analyze renewable energy pros and cons');
// result.synthesis — Final combined answer
// result.subTaskResults — Individual task outputs
// result.totalTokensUsed — Token usage across all tasks
await orchestrator.destroy();
```

### OrchestratorConfig

```typescript
interface OrchestratorConfig {
  sdk: FabstirSDKCore;
  chainId: number;
  privateKey?: string;           // EOA authentication
  signer?: SignerLike;           // Account Kit authentication
  models: {
    fast?: string;               // Quick tasks
    deep?: string;               // Complex reasoning
    planning?: string;           // Task decomposition
  };
  maxConcurrentSessions: number; // Pool size (>= 2)
  budget: BudgetConfig;
  proofGracePeriodMs?: number;   // Grace period for proof submission
  x402?: X402Config;             // Optional x402 payment config
}

interface BudgetConfig {
  maxDepositPerSubTask: string;  // USDC per task
  maxTotalDeposit: string;       // Total USDC budget
  maxSubTasks: number;           // Max parallel tasks
}
```

### Orchestration Patterns

Three reusable execution patterns:

```typescript
import { fanOut, pipeline, mapReduce } from '@fabstir/orchestrator';

// Fan-out: N independent tasks in parallel
const results = await fanOut(pool, tasks, options, signal);

// Pipeline: Sequential, each receives prior result
const result = await pipeline(pool, tasks, options, signal);

// Map-reduce: Parallel mappers + single reducer
const result = await mapReduce(pool, mapTasks, reduceTask, options, signal);
```

### Session Multiplexing

SessionPool automatically caches sessions per model. When a subtask finishes, its session is cached instead of destroyed. The next subtask using the same model reuses it — no new deposit required.

| Scenario | Sessions Before | After | Savings |
|----------|----------------|-------|---------|
| 1 plan + 3 tasks (2 fast, 1 deep) | 4 | 3 | 25% |
| 1 plan + 4 tasks (2 fast, 2 deep) | 5 | 3 | 40% |
| 1 plan + 5 tasks (all fast) | 6 | 2 | 67% |

### A2A Protocol (Agent-to-Agent)

#### Running as A2A Server

```typescript
import { OrchestratorA2AServer } from '@fabstir/orchestrator';

const server = new OrchestratorA2AServer(orchestrator, { port: 3100 });
await server.start();
// GET  /.well-known/agent.json  — Agent discovery
// POST /v1/orchestrate           — Execute orchestration
// DELETE /v1/orchestrate/:taskId — Cancel task
```

#### Discovering External Agents

```typescript
import { AgentDiscovery, A2AClientPool } from '@fabstir/orchestrator';

const discovery = new AgentDiscovery();
await discovery.register('https://other-agent.example.com');
const agents = discovery.findBySkill('code-review');
```

### x402 Payment Protocol

HTTP-native USDC micropayments between agents using EIP-3009 `transferWithAuthorization`.

#### Server (receiving payments)

```typescript
import { x402PaymentGate, X402PaymentValidator } from '@fabstir/orchestrator';

// Express middleware — returns 402 if payment missing
app.use('/v1/orchestrate', x402PaymentGate({
  pricing: { amount: '0.01', currency: 'USDC', network: 'base-sepolia' },
  payTo: '0xYourAddress',
}));
```

#### Client (sending payments)

```typescript
import { X402PaymentHandler, X402BudgetTracker } from '@fabstir/orchestrator';

const handler = new X402PaymentHandler(signerProvider, usdcAddress);
const budget = new X402BudgetTracker(1.0); // $1 max spend

// Automatically handles 402 responses
const header = await handler.createPaymentHeader(paymentRequirements);
```

## Support

- GitHub Issues: https://github.com/fabstir/fabstir-llm-sdk/issues
- Documentation: https://docs.fabstir.com
- Discord: https://discord.gg/fabstir

## License

MIT License - See LICENSE file for details.