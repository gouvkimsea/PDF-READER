import type { TTSProviderId } from '../../types';
import { BrowserSpeechEngine } from './browserSpeechEngine';
import { PiperVoiceEngine } from './piperVoiceEngine';
import type { TTSProvider } from './types';

export type TTSProviderKind = 'local-primary' | 'local-optional' | 'external-cloud';

export interface TTSProviderRegistration {
  id: TTSProviderId;
  label: string;
  kind: TTSProviderKind;
  provider: TTSProvider;
}

export interface ProviderEnvironment {
  piperAvailable: boolean;
  externalAvailable: boolean;
  isOnline: boolean;
  allowExternalProviders: boolean;
}

export type ProviderResolutionResult =
  | {
      ok: true;
      providerId: TTSProviderId;
      kind: TTSProviderKind;
      provider: TTSProvider;
      isAudioStream: boolean;
    }
  | {
      ok: false;
      providerId: TTSProviderId;
      error: string;
    };

/**
 * Centralized modular registry for local and opt-in external TTS providers.
 * Always defaults to the local Piper TTS engine and refuses silent fallback when unavailable.
 */
export class TTSProviderManager {
  readonly defaultProviderId: TTSProviderId = 'piper';
  private readonly registry = new Map<TTSProviderId, TTSProviderRegistration>();

  constructor(options?: {
    piperEngine?: PiperVoiceEngine;
    browserEngine?: BrowserSpeechEngine;
    externalProviders?: TTSProviderRegistration[];
  }) {
    this.register({
      id: 'piper',
      label: 'Piper Local',
      kind: 'local-primary',
      provider: options?.piperEngine ?? new PiperVoiceEngine(),
    });
    this.register({
      id: 'browser',
      label: 'Browser Speech',
      kind: 'local-optional',
      provider: options?.browserEngine ?? new BrowserSpeechEngine(),
    });
    if (options?.externalProviders) {
      for (const entry of options.externalProviders) {
        this.register(entry);
      }
    }
  }

  register(entry: TTSProviderRegistration): void {
    this.registry.set(entry.id, entry);
  }

  listProviders(includeExternal: boolean): TTSProviderRegistration[] {
    return Array.from(this.registry.values()).filter(
      (entry) => includeExternal || entry.kind !== 'external-cloud'
    );
  }

  getProvider(id: TTSProviderId): TTSProvider | null {
    return this.registry.get(id)?.provider ?? null;
  }

  resolve(
    requestedId: TTSProviderId | undefined,
    env: ProviderEnvironment
  ): ProviderResolutionResult {
    const providerId: TTSProviderId = requestedId ?? this.defaultProviderId;
    const entry = this.registry.get(providerId);

    if (!entry) {
      return {
        ok: false,
        providerId,
        error: `Selected TTS provider '${providerId}' is not registered. Reset to Local Piper TTS or retry.`,
      };
    }

    if (entry.kind === 'external-cloud') {
      if (!env.allowExternalProviders) {
        return {
          ok: false,
          providerId,
          error:
            'External cloud TTS providers are disabled. Enable optional external providers in Audio Settings or use Piper Local.',
        };
      }
      if (!env.isOnline || !env.externalAvailable) {
        return {
          ok: false,
          providerId,
          error:
            'External neural TTS provider is unavailable offline or unconfigured. Switch back to Piper Local or retry when connected.',
        };
      }
      return {
        ok: true,
        providerId,
        kind: entry.kind,
        provider: entry.provider,
        isAudioStream: true,
      };
    }

    if (entry.id === 'piper') {
      if (!env.piperAvailable) {
        return {
          ok: false,
          providerId: 'piper',
          error:
            'Local Piper TTS engine is unavailable (http://127.0.0.1:8000). Start your local Piper server and click Retry.',
        };
      }
      return {
        ok: true,
        providerId: 'piper',
        kind: entry.kind,
        provider: entry.provider,
        isAudioStream: true,
      };
    }

    if (!entry.provider.isSupported()) {
      return {
        ok: false,
        providerId: entry.id,
        error: `${entry.label} is not supported in this environment. Select Piper Local and retry.`,
      };
    }

    return {
      ok: true,
      providerId: entry.id,
      kind: entry.kind,
      provider: entry.provider,
      isAudioStream: false,
    };
  }

  stopAll(): void {
    for (const entry of this.registry.values()) {
      entry.provider.stop();
    }
  }

  disposeAll(): void {
    for (const entry of this.registry.values()) {
      const maybeDisposable = entry.provider as TTSProvider & { dispose?: () => void };
      if (typeof maybeDisposable.dispose === 'function') {
        maybeDisposable.dispose();
      } else {
        entry.provider.stop();
      }
    }
  }
}
