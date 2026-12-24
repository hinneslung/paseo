import { describe, expect, it } from "vitest";
import {
  discoverDaemonEndpoint,
  parseDaemonEndpointCandidate,
  probeDaemonPasswordStatus,
  validateDaemonPassword,
  type FetchLike,
  type ProbeRequestInit,
  type ProbeResponseLike,
} from "./discovery";

interface FetchCall {
  url: string;
  init?: ProbeRequestInit;
}

interface FetchStep {
  status?: number;
  body?: unknown;
  error?: Error;
  hang?: boolean;
}

class FakeResponse implements ProbeResponseLike {
  constructor(
    readonly status: number,
    private readonly body: unknown,
  ) {}

  async json(): Promise<unknown> {
    return this.body;
  }
}

function createFetch(steps: FetchStep[]): { fetch: FetchLike; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const queue = [...steps];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      const next = queue.shift();
      if (!next) {
        throw new Error("Unexpected fetch call");
      }
      if (next.error) {
        throw next.error;
      }
      if (next.hang) {
        return await new Promise<ProbeResponseLike>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      }
      return new FakeResponse(next.status ?? 200, next.body ?? {});
    },
  };
}

describe("daemon discovery", () => {
  it("resolves an explicit endpoint that returns /api/status 200", async () => {
    const { fetch, calls } = createFetch([
      { status: 200, body: { serverId: "server-1", version: "0.1.96" } },
    ]);

    const result = await discoverDaemonEndpoint({
      settingEndpoint: "192.168.1.194:6768",
      fetch,
    });

    expect(result).toMatchObject({
      endpoint: "192.168.1.194:6768",
      source: "setting",
      requiresPassword: false,
      available: true,
      serverId: "server-1",
      version: "0.1.96",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://192.168.1.194:6768/api/status");
    expect(calls[0]?.init?.headers).toBeUndefined();
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("marks a live 401 endpoint as requiring a password", async () => {
    const { fetch } = createFetch([{ status: 401 }]);

    const result = await discoverDaemonEndpoint({
      envEndpoint: "127.0.0.1:6768",
      fetch,
    });

    expect(result).toMatchObject({
      endpoint: "127.0.0.1:6768",
      source: "env",
      requiresPassword: true,
      available: true,
    });
  });

  it("tries the next candidate after a connection failure", async () => {
    const { fetch, calls } = createFetch([
      { error: new Error("ECONNREFUSED") },
      { status: 200, body: { serverId: "server-config", version: "0.1.97" } },
    ]);

    const result = await discoverDaemonEndpoint({
      settingEndpoint: "127.0.0.1:6767",
      configListen: "192.168.1.194:6768",
      fetch,
    });

    expect(result).toMatchObject({
      endpoint: "192.168.1.194:6768",
      source: "config",
      available: true,
      serverId: "server-config",
      version: "0.1.97",
    });
    expect(calls.map((call) => call.url)).toEqual([
      "http://127.0.0.1:6767/api/status",
      "http://192.168.1.194:6768/api/status",
    ]);
  });

  it("normalizes wildcard listen hosts to loopback and rejects socket paths", () => {
    expect(parseDaemonEndpointCandidate({ source: "config", value: "0.0.0.0:6767" })).toEqual({
      source: "config",
      endpoint: "127.0.0.1:6767",
    });
    expect(parseDaemonEndpointCandidate({ source: "config", value: "/tmp/paseo.sock" })).toEqual({
      source: "config",
      message: "Socket/pipe daemon listen targets are not supported in VS Code v1.",
    });
  });

  it("validates passwords with an Authorization bearer header", async () => {
    const { fetch, calls } = createFetch([
      { status: 200, body: { serverId: "server-1", version: "0.1.96" } },
    ]);

    await expect(
      validateDaemonPassword({ endpoint: "192.168.1.194:6768", password: "test-password", fetch }),
    ).resolves.toBe(true);
    expect(calls[0]?.url).toBe("http://192.168.1.194:6768/api/status");
    expect(calls[0]?.init?.headers).toEqual({ Authorization: "Bearer test-password" });
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([503, 429])(
    "pins a busy (%s) candidate instead of falling through to the next one",
    async (status) => {
      const { fetch, calls } = createFetch([
        { status },
        { status: 200, body: { serverId: "server-other", version: "0.1.97" } },
      ]);

      const result = await discoverDaemonEndpoint({
        settingEndpoint: "127.0.0.1:6767",
        configListen: "192.168.1.194:6768",
        fetch,
      });

      expect(result).toMatchObject({
        endpoint: "127.0.0.1:6767",
        source: "setting",
        available: true,
        requiresPassword: false,
        serverId: null,
      });
      expect(calls).toHaveLength(1);
    },
  );

  it("distinguishes invalid, valid, and unavailable password probes", async () => {
    await expect(
      probeDaemonPasswordStatus({
        endpoint: "127.0.0.1:6767",
        password: "wrong-password",
        fetch: createFetch([{ status: 401 }]).fetch,
      }),
    ).resolves.toBe("invalid");
    await expect(
      probeDaemonPasswordStatus({
        endpoint: "127.0.0.1:6767",
        password: "right-password",
        fetch: createFetch([{ status: 200, body: {} }]).fetch,
      }),
    ).resolves.toBe("valid");
    await expect(
      probeDaemonPasswordStatus({
        endpoint: "127.0.0.1:6767",
        password: "right-password",
        fetch: createFetch([{ status: 503 }]).fetch,
      }),
    ).resolves.toBe("unavailable");
    await expect(
      probeDaemonPasswordStatus({
        endpoint: "127.0.0.1:6767",
        password: "right-password",
        fetch: createFetch([{ hang: true }]).fetch,
        timeoutMs: 20,
      }),
    ).resolves.toBe("unavailable");
  });
});
