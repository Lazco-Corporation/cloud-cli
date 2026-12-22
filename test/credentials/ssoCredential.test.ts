import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readConfig, writeConfig } from "../../src/config/configFile";
import type { CliError } from "../../src/core/errors";
import { ApiClient } from "../../src/core/request/client";
import { RateLimiter } from "../../src/core/request/rateLimiter";
import { SsoCredential } from "../../src/credentials/ssoCredential";
import type { SsoRecord } from "../../src/credentials/ssoRecord";
import { makeHome } from "../helpers/cli";
import { FakeProvider } from "../helpers/fakeProvider";
import { accountOf, memoryKeychain } from "../helpers/keychain";

let provider: FakeProvider;
let home: Awaited<ReturnType<typeof makeHome>>;
let configPath: string;

beforeEach(async () => {
  provider = new FakeProvider();
  home = await makeHome();
  configPath = join(home.home, "config", "lazco", "config.json");
});

afterEach(async () => {
  provider.stop();
  await home.cleanup();
});

function credentialOf(
  record: SsoRecord,
  options: {
    fetch?: typeof fetch;
    keychain?: ReturnType<typeof memoryKeychain>;
    refreshTimeoutMs?: number;
  } = {},
): SsoCredential {
  const limiter = new RateLimiter();
  return new SsoCredential({
    profileName: "default",
    configPath,
    keychain: options.keychain ?? memoryKeychain(),
    apiUrl: provider.apiUrl,
    record,
    client: (url) =>
      new ApiClient({ apiUrl: url, userAgent: "lazco-test", limiter, fetch: options.fetch }),
    onSecret: () => undefined,
    refreshTimeoutMs: options.refreshTimeoutMs,
  });
}

/** A `fetch` that runs `hook` around each request to a path that ends in `suffix`. */
function fetchWith(
  suffix: string,
  hook: (send: () => Promise<Response>) => Promise<Response>,
): typeof fetch {
  return ((input: string, init?: RequestInit) =>
    String(input).endsWith(suffix)
      ? hook(() => fetch(input, init))
      : fetch(input, init)) as typeof fetch;
}

async function storedRecord(): Promise<SsoRecord> {
  return JSON.parse(await readFile(configPath, "utf8")).profiles.default.credential.sso;
}

const refreshes = () => provider.requestsTo("/oidc/token", "refresh_token");

describe("calls of one process", () => {
  test("three calls while one refresh runs make one refresh request and share its pair", async () => {
    provider.refreshDelayMs = 200;
    const record = provider.record({ lifetimeSeconds: 30 });
    await provider.seedFileProfile(configPath, "default", record);
    const credential = credentialOf(record);
    const bearers = await Promise.all([
      credential.bearer(),
      credential.bearer(),
      credential.bearer(),
    ]);
    expect(provider.requestsTo("/oidc/token", "refresh_token")).toHaveLength(1);
    expect(new Set(bearers).size).toBe(1);
    expect(bearers[0]).not.toBe(record.accessToken);
  });

  test("calls that wait on a refresh that ends the sign-in get its error, and send nothing more", async () => {
    provider.refreshDelayMs = 200;
    const record = provider.record({ lifetimeSeconds: 30 });
    (provider.families[0] as { revoked: boolean }).revoked = true;
    await provider.seedFileProfile(configPath, "default", record);
    const credential = credentialOf(record);
    const outcomes = await Promise.allSettled([
      credential.bearer(),
      credential.bearer(),
      credential.bearer(),
    ]);
    expect(provider.requestsTo("/oidc/token", "refresh_token")).toHaveLength(1);
    const messages = outcomes.map((outcome) =>
      outcome.status === "rejected" ? (outcome.reason as Error).message : "fulfilled",
    );
    expect(new Set(messages).size).toBe(1);
    expect(messages[0]).toContain("has ended");
  });
});

describe("a refresh whose answer does not come", () => {
  test("is sent once more when the connection drops, and the pair is stored", async () => {
    const record = provider.record({ lifetimeSeconds: 30 });
    await provider.seedFileProfile(configPath, "default", record);
    let drops = 1;
    const credential = credentialOf(record, {
      // The provider rotates the token, and the answer is lost.
      fetch: fetchWith("/oidc/token", async (send) => {
        const answer = await send();
        if (drops > 0) {
          drops -= 1;
          throw new TypeError("socket closed");
        }
        return answer;
      }),
    });
    const bearer = await credential.bearer();
    expect(refreshes()).toHaveLength(2);
    expect((await storedRecord()).accessToken).toBe(bearer);
    expect((await storedRecord()).refreshToken).not.toBe(record.refreshToken);
  });

  test("fails after a second timeout, and keeps the stored credential", async () => {
    provider.refreshDelayMs = 400;
    const record = provider.record({ lifetimeSeconds: 30 });
    await provider.seedFileProfile(configPath, "default", record);
    const error = (await credentialOf(record, { refreshTimeoutMs: 100 })
      .bearer()
      .catch((thrown: unknown) => thrown)) as CliError;
    expect(error.code).toBe("CLI_TIMEOUT");
    expect(refreshes()).toHaveLength(2);
    expect(await storedRecord()).toEqual(record);
  });

  test("an OAuth error is an answer, and is not sent again", async () => {
    const record = provider.record({ lifetimeSeconds: 30 });
    (provider.families[0] as { revoked: boolean }).revoked = true;
    await provider.seedFileProfile(configPath, "default", record);
    await expect(credentialOf(record).bearer()).rejects.toThrow("has ended");
    expect(refreshes()).toHaveLength(1);
  });
});

describe("another process that refreshed while this one slept", () => {
  /** The pair the other process stored, of the same sign-in. */
  function newer(record: SsoRecord): SsoRecord {
    return {
      ...provider.record({}),
      signInId: record.signInId,
    };
  }

  test("during discovery: its pair is used, and no refresh is sent", async () => {
    const record = provider.record({ lifetimeSeconds: 30 });
    const other = newer(record);
    await provider.seedFileProfile(configPath, "default", record);
    const credential = credentialOf(record, {
      fetch: fetchWith("/openid-configuration", async (send) => {
        await provider.seedFileProfile(configPath, "default", other);
        return await send();
      }),
    });
    expect(await credential.bearer()).toBe(other.accessToken);
    expect(refreshes()).toHaveLength(0);
    expect(await storedRecord()).toEqual(other);
  });

  test("between two tries: its pair is used, and the old token is not sent again", async () => {
    // The provider ends the sign-in of any rotated token that comes back.
    provider.graceMs = 0;
    const record = provider.record({ lifetimeSeconds: 30 });
    const other = newer(record);
    await provider.seedFileProfile(configPath, "default", record);
    const credential = credentialOf(record, {
      fetch: fetchWith("/oidc/token", async (send) => {
        await send();
        await provider.seedFileProfile(configPath, "default", other);
        throw new TypeError("socket closed");
      }),
    });
    expect(await credential.bearer()).toBe(other.accessToken);
    expect(refreshes()).toHaveLength(1);
    expect(provider.families[0]?.revoked).toBe(false);
    expect(await storedRecord()).toEqual(other);
  });

  test("a new sign-in stays when the old one turns out to have ended", async () => {
    const record = provider.record({ lifetimeSeconds: 30 });
    (provider.families[0] as { revoked: boolean }).revoked = true;
    const signedInAgain = provider.record({});
    await provider.seedFileProfile(configPath, "default", record);
    const credential = credentialOf(record, {
      fetch: fetchWith("/oidc/token", async (send) => {
        const answer = await send();
        await provider.seedFileProfile(configPath, "default", signedInAgain);
        return answer;
      }),
    });
    await expect(credential.bearer()).rejects.toThrow("has ended");
    expect(await storedRecord()).toEqual(signedInAgain);
  });

  test("during the refresh: its pair is used and stays in the file store", async () => {
    const record = provider.record({ lifetimeSeconds: 30 });
    const other = newer(record);
    await provider.seedFileProfile(configPath, "default", record);
    const credential = credentialOf(record, {
      fetch: fetchWith("/oidc/token", async (send) => {
        const answer = await send();
        await provider.seedFileProfile(configPath, "default", other);
        return answer;
      }),
    });
    expect(await credential.bearer()).toBe(other.accessToken);
    expect(refreshes()).toHaveLength(1);
    expect(await storedRecord()).toEqual(other);
  });

  test("during the refresh: its pair is used and stays in the keychain", async () => {
    const record = provider.record({ lifetimeSeconds: 30 });
    const other = newer(record);
    const keychain = memoryKeychain();
    const account = accountOf("default");
    await provider.seedFileProfile(configPath, "default", record);
    const config = await readConfig(configPath);
    (config.profiles.default as { credential: unknown }).credential = {
      store: "keychain",
      account,
    };
    await writeConfig(configPath, config);
    await keychain.set(account, JSON.stringify(record));
    const credential = credentialOf(record, {
      keychain,
      fetch: fetchWith("/oidc/token", async (send) => {
        const answer = await send();
        await keychain.set(account, JSON.stringify(other));
        return answer;
      }),
    });
    expect(await credential.bearer()).toBe(other.accessToken);
    expect(JSON.parse((await keychain.get(account)) as string)).toEqual(other);
  });
});
