import { type Profile, profileOf, readConfig, updateConfig } from "../config/configFile";
import { CliError } from "../core/errors";
import type { ApiClient } from "../core/request/client";
import { type Clock, SYSTEM_CLOCK } from "../core/request/clock";
import {
  CLI_CLIENT_ID,
  type OAuthAnswer,
  postOAuthForm,
  readProvider,
  readTokenAnswer,
} from "../sso/oauth";
import type { Credential } from "./credential";
import type { Keychain } from "./keychain";
import { withProfileLock } from "./lock";
import type { SsoRecord } from "./ssoRecord";
import { forgetCredential, loadCredential, replaceKeychainRecord } from "./store";

/** An access token that expires within this is refreshed before a request. */
export const REFRESH_MARGIN_MS = 60_000;

/** How long one try of a refresh, or of the discovery before it, waits. */
export const REFRESH_TIMEOUT_MS = 10_000;
/** Tries of a refresh in all. Two time out within the provider's 30 seconds. */
const REFRESH_ATTEMPTS = 2;

function gotNoAnswer(error: unknown): boolean {
  return (
    error instanceof CliError && (error.code === "CLI_NETWORK" || error.code === "CLI_TIMEOUT")
  );
}

export type SsoCredentialOptions = {
  profileName: string;
  configPath: string;
  keychain: Keychain;
  /** The profile's API URL, whose discovery document names the token endpoint. */
  apiUrl: string;
  record: SsoRecord;
  /** A client for a full URL, without a credential. */
  client: (url: string) => ApiClient;
  /** Wall-clock time, because the expiry is stored and read by other processes. */
  clock?: Clock;
  /** Keeps each token out of every output as soon as the process holds it. */
  onSecret: (value: string) => void;
  lockWaitMs?: number;
  refreshTimeoutMs?: number;
};

/** The sign-in of a profile, read again from its store. */
type Stored = { profile: Profile; record: SsoRecord };

/**
 * The credential of an SSO profile. It refreshes the access token before a
 * request when the token expires within 60 seconds, and once after a 401,
 * under the profile's file lock, so parallel processes of one profile make
 * one refresh between them.
 */
export class SsoCredential implements Credential {
  readonly cacheKey: string;
  private readonly options: SsoCredentialOptions;
  private readonly clock: Clock;
  private record: SsoRecord;
  private readonly seen = new Set<string>();
  private pending: Promise<SsoRecord> | undefined;

  constructor(options: SsoCredentialOptions) {
    this.options = options;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.record = options.record;
    // One sign-in keeps its id across refreshes, so its cache entries do too.
    this.cacheKey = `sso:${options.record.signInId}`;
    this.remember(options.record);
  }

  secrets(): readonly string[] {
    return [...this.seen];
  }

  async bearer(): Promise<string> {
    return (await this.current(undefined)).accessToken;
  }

  async renewAfterUnauthorized(rejected: string): Promise<string | undefined> {
    const record = await this.current(rejected);
    return record.accessToken === rejected ? undefined : record.accessToken;
  }

  /** A record whose access token is not `rejected` and is not about to expire. */
  private usable(record: SsoRecord, rejected: string | undefined): boolean {
    return (
      record.accessToken !== rejected &&
      record.accessTokenExpiresAt - this.clock.now() > REFRESH_MARGIN_MS
    );
  }

  private async current(rejected: string | undefined): Promise<SsoRecord> {
    // A call that comes while another one of this process refreshes takes that
    // refresh's outcome, its error included, instead of starting one more.
    const inFlight = this.pending;
    if (inFlight !== undefined) {
      await inFlight;
      return this.current(rejected);
    }
    if (this.usable(this.record, rejected)) {
      return this.record;
    }
    this.pending = withProfileLock(
      {
        configPath: this.options.configPath,
        profileName: this.options.profileName,
        waitMs: this.options.lockWaitMs,
      },
      () => this.refreshUnderLock(rejected),
    );
    try {
      this.record = await this.pending;
      return this.record;
    } finally {
      this.pending = undefined;
    }
  }

  private remember(record: SsoRecord): void {
    for (const value of [record.accessToken, record.refreshToken]) {
      this.seen.add(value);
      this.options.onSecret(value);
    }
  }

  /** The profile's sign-in as its store holds it now, which another process may have refreshed. */
  private async readStored(): Promise<Stored> {
    const { profileName, configPath, keychain } = this.options;
    const profile = profileOf(await readConfig(configPath), profileName);
    if (profile?.method !== "sso") {
      throw new CliError(
        "CLI_NOT_LOGGED_IN",
        `Profile ${profileName} is no longer signed in, because another lazco process signed it out or its sign-in ended: run lazco auth login --sso --profile ${profileName}`,
      );
    }
    const secret = await loadCredential(keychain, profileName, "sso", profile.credential);
    const record = (secret as { sso: SsoRecord }).sso;
    if (record.signInId !== this.record.signInId) {
      throw new CliError(
        "CLI_NOT_LOGGED_IN",
        `Profile ${profileName} was signed in again by another lazco process: run the command again, or restart lazco mcp`,
      );
    }
    return { profile, record };
  }

  private async refreshUnderLock(rejected: string | undefined): Promise<SsoRecord> {
    const before = await this.readStored();
    this.remember(before.record);
    if (this.usable(before.record, rejected)) {
      return before.record;
    }
    const timeoutMs = this.options.refreshTimeoutMs ?? REFRESH_TIMEOUT_MS;
    const provider = await readProvider(this.options.client(this.options.apiUrl), { timeoutMs });
    let stored: Stored;
    let answer: OAuthAnswer;
    for (let attempt = 1; ; attempt += 1) {
      // A process that slept past the lock's 10 seconds runs beside the one that took it.
      // Presenting a refresh token the other one already replaced ends the sign-in, so read the
      // store again right before every try.
      stored = await this.readStored();
      this.remember(stored.record);
      if (this.usable(stored.record, rejected)) {
        return stored.record;
      }
      if (provider.issuer !== stored.record.issuer) {
        throw new CliError(
          "CLI_BAD_RESPONSE",
          `The API now names the issuer ${provider.issuer}, not ${stored.record.issuer} of this sign-in`,
        );
      }
      try {
        answer = await postOAuthForm(
          this.options.client,
          provider.tokenEndpoint,
          {
            grant_type: "refresh_token",
            refresh_token: stored.record.refreshToken,
            client_id: CLI_CLIENT_ID,
          },
          { timeoutMs },
        );
        break;
      } catch (error) {
        // The provider may have rotated the token already, and answers a repeat within 30
        // seconds with the same pair.
        if (attempt === REFRESH_ATTEMPTS || !gotNoAnswer(error)) {
          throw error;
        }
      }
    }
    if (!answer.ok) {
      if (answer.error === "invalid_grant") {
        const leftover = await this.forget(stored.profile);
        const name = this.options.profileName;
        throw new CliError(
          "CLI_NOT_LOGGED_IN",
          `The SSO sign-in of profile ${name} has ended, so its credential is deleted${leftover === undefined ? "" : `, except the keychain entry ${leftover}, which holds dead tokens and which the OS's keychain tool can delete`}: sign in again with lazco auth login --sso --profile ${name}`,
          { oauthError: answer.error },
        );
      }
      throw new CliError(
        "CLI_BAD_RESPONSE",
        `The token endpoint refused the refresh: ${answer.error}`,
        { oauthError: answer.error },
      );
    }
    const tokens = readTokenAnswer(answer.body);
    const record: SsoRecord = {
      ...stored.record,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      accessTokenExpiresAt: this.clock.now() + tokens.expiresInSeconds * 1000,
    };
    this.remember(record);
    return await this.store(stored, record);
  }

  /**
   * Stores the new pair before the lock is released, so the next process
   * reads it, and returns the pair to use. That is the stored one when another
   * process replaced the pair `presented` while this one waited for its
   * answer: writing an older pair over a newer one would end the sign-in at
   * the next refresh. A pair that cannot be stored is dropped unused, so the
   * provider still takes the old refresh token.
   */
  private async store(presented: Stored, record: SsoRecord): Promise<SsoRecord> {
    const { profileName, configPath, keychain } = this.options;
    const { credential } = presented.profile;
    const replaced = (current: SsoRecord) => current.refreshToken !== presented.record.refreshToken;
    let kept = record;
    try {
      if (credential.store === "keychain") {
        const current = (await this.readStored()).record;
        if (replaced(current)) {
          kept = current;
        } else {
          await replaceKeychainRecord(keychain, profileName, credential.account, record);
        }
      } else {
        // Compared under the config lock, which this process may have waited for.
        await updateConfig(configPath, (config) => {
          const current = profileOf(config, profileName);
          if (
            current?.credential.store !== "file" ||
            current.credential.sso?.signInId !== record.signInId
          ) {
            throw new CliError(
              "CLI_INTERNAL",
              `Profile ${profileName} changed while its sign-in was refreshed`,
            );
          }
          if (replaced(current.credential.sso)) {
            kept = current.credential.sso;
          } else {
            current.credential = { store: "file", sso: record };
          }
        });
      }
    } catch (error) {
      const failure =
        error instanceof CliError
          ? error
          : new CliError("CLI_INTERNAL", error instanceof Error ? error.message : String(error));
      throw new CliError(
        failure.code,
        `${failure.message}. Run the command again, and if it fails too, sign in again with lazco auth login --sso --profile ${profileName}`,
        failure.details,
      );
    }
    this.remember(kept);
    return kept;
  }

  /**
   * Deletes the stored credential and the profile of an ended sign-in. Returns
   * the keychain account that could not be deleted, if any, for the error to name.
   * A profile that was signed in again in the meantime stays.
   */
  private async forget(profile: Profile): Promise<string | undefined> {
    const { profileName, configPath, keychain } = this.options;
    // The provider ended the sign-in, so an entry left behind holds dead tokens only.
    const leftover = await forgetCredential(keychain, profileName, profile.credential).then(
      () => undefined,
      () => (profile.credential.store === "keychain" ? profile.credential.account : undefined),
    );
    await updateConfig(configPath, (config) => {
      const current = profileOf(config, profileName)?.credential;
      const same =
        current?.store === "keychain"
          ? profile.credential.store === "keychain" &&
            current.account === profile.credential.account
          : current?.sso?.signInId === this.record.signInId;
      if (!same) {
        return;
      }
      delete config.profiles[profileName];
      if (config.currentProfile === profileName) {
        delete config.currentProfile;
      }
    });
    return leftover;
  }
}
