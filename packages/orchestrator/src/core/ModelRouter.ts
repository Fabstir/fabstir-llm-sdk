import type { FabstirSDKCore } from '@fabstir/sdk-core';
import { hostAdmits } from '@fabstir/sdk-core';
import type { OrchestratorTask, ModelAssignment } from '../types';

export class ModelRouter {
  private readonly sdk: FabstirSDKCore;
  private readonly models: { fast?: string; deep?: string };
  /** FABSTIR_HOST: the one host the daemon uses (0.10.3 P3). */
  private readonly host?: string;
  private availableModels: string[] = [];

  /** Card mode (0.11.0 CK1 D12): a host's access rule concerns the user's account and the payment service checks it. */
  private readonly card: boolean;

  constructor(sdk: FabstirSDKCore, models: { fast?: string; deep?: string }, opts: { host?: string; card?: boolean } = {}) {
    this.sdk = sdk;
    this.models = models;
    this.host = opts.host;
    this.card = opts.card === true;
  }

  async initialize(): Promise<void> {
    const modelManager = this.sdk.getModelManager();
    const modelsWithHosts = await modelManager.getAvailableModelsWithHosts();
    const toStr = (m: any) => `${m.model.huggingfaceRepo}:${m.model.fileName}`;

    this.availableModels = modelsWithHosts.map(toStr);
    const availableSet = new Set(
      modelsWithHosts.filter((m: any) => m.hostCount > 0).map(toStr),
    );

    // The account a host's access rule is compared with: the session's depositor (the payer under a delegate; 0.10.3 P3).
    // Read only when a host must be looked at: a pinned host, or a model left with none.
    const account = (): string | undefined => (this.sdk as any).getAccessAccount();
    const hostManager = (): any => (this.sdk as any).getHostManager();
    const idOf = new Map(modelsWithHosts.map((m: any) => [toStr(m), m.model.modelId] as [string, string]));

    if (this.host) {
      // A pinned host is checked itself: the filtered list (discovery's view) does not decide for a host the settings name
      const info = await hostManager().getHostInfo(this.host);
      // The registry answers an unknown address with isRegistered false rather than an error (review round 1)
      // getHostStatus also answers isRegistered false when the registry read itself failed (an RPC error), so say both
      if (info.isRegistered !== true) throw new Error(`Host ${this.host} (FABSTIR_HOST) is not registered in the NodeRegistry, or the registry could not be read (check the RPC)`);
      if (info.isActive !== true) throw new Error(`Host ${this.host} (FABSTIR_HOST) is registered but not active`);
      for (const [role, model] of Object.entries(this.models)) {
        if (!model) continue;
        const modelId = idOf.get(model);
        if (!modelId) throw new Error(`Configured ${role} model "${model}" is not an approved model`);
        if (!(info.supportedModels ?? []).includes(modelId)) {
          throw new Error(`Host ${this.host} (FABSTIR_HOST) does not serve the configured ${role} model "${model}"`);
        }
      }
      // In card mode the named host is taken as named: never compared with the daemon's own key (HOST_PRIVATE comes from the service)
      if (!this.card && !hostAdmits(info.metadata, account())) {
        throw new Error(`Host ${this.host} (FABSTIR_HOST) is private and does not admit account ${account() ?? '(none)'}, `
          + 'the account that funds its sessions (the payer under a delegate)');
      }
      return;
    }

    for (const [role, model] of Object.entries(this.models)) {
      if (model && !availableSet.has(model)) {
        const modelId = idOf.get(model);
        const all: any[] = modelId ? await hostManager().findHostsForModel(modelId) : [];
        const closed = all.filter((h) => !hostAdmits(h.metadata, account()));
        if (closed.length > 0) {
          throw new Error(`Configured ${role} model "${model}" has no available hosts: ${closed.length} host(s) serving it `
            + `are private and do not admit account ${account() ?? '(none)'}, the account that funds its sessions`);
        }
        throw new Error(`Configured ${role} model "${model}" has no available hosts`);
      }
    }
  }

  private mk(target: 'internal' | 'external-a2a', model: string, reason: string): ModelAssignment {
    return { target, model, reason };
  }

  assign(task: OrchestratorTask): ModelAssignment {
    const hints = task.hints;

    // External agent delegation
    if (hints?.externalAgentUrl) {
      return this.mk('external-a2a', hints.externalAgentUrl, 'Task delegated to external agent');
    }

    // Explicit preferred model hint
    if (hints?.preferredModel) {
      const model = this.models[hints.preferredModel] ?? this.models.fast!;
      return this.mk('internal', model, `Explicit hint: ${hints.preferredModel}`);
    }

    // Tool-calling always needs deep (small models unreliable at JSON)
    if (task.taskType === 'tool-calling') {
      return this.mk('internal', this.models.deep!, 'Tool-calling requires deep model for reliable JSON');
    }

    // Analysis: small tasks go to fast, larger to deep
    if (task.taskType === 'analysis') {
      if (hints?.estimatedTokens !== undefined && hints.estimatedTokens < 2000) {
        return this.mk('internal', this.models.fast!, `Small analysis (${hints.estimatedTokens} tokens) routed to fast`);
      }
      return this.mk('internal', this.models.deep!, 'Analysis task routed to deep model');
    }

    // Synthesis always deep
    if (task.taskType === 'synthesis') {
      return this.mk('internal', this.models.deep!, 'Synthesis task routed to deep model');
    }

    // Default: fast model for unknown task types
    return this.mk('internal', this.models.fast!, `Default routing for taskType "${task.taskType}"`);
  }

  getAvailableModels(): string[] {
    return [...this.availableModels];
  }
}
