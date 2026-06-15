import { describe, it, expect, beforeEach, afterEach, mock } from "bun:test";
import { ROOT_CONTEXT, trace } from "@opentelemetry/api";
import type {
  ReadableSpan,
  SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import {
  LangfusePlugin,
  LoopGrouper,
  UserOverrideProcessor,
  textFromParts,
} from "./index";

const mockForceFlush = mock(() => Promise.resolve());
const mockStart = mock(() => {});
const mockShutdown = mock(() => Promise.resolve());

mock.module("@langfuse/otel", () => ({
  LangfuseSpanProcessor: mock(() => ({
    forceFlush: mockForceFlush,
  })),
}));

mock.module("@opentelemetry/sdk-node", () => ({
  NodeSDK: mock(() => ({
    start: mockStart,
    shutdown: mockShutdown,
  })),
}));

const mockLog = mock(() => {});

const createMockClient = () => ({
  app: {
    log: mockLog,
  },
});

const mockPluginInput = (clientOverrides = {}) =>
  ({
    client: { ...createMockClient(), ...clientOverrides },
    project: { id: "proj-123", worktree: "/test" },
    directory: "/test/dir",
    worktree: "/test/worktree",
    serverUrl: new URL("http://localhost:3000"),
    $: {},
  }) as any;

describe("LangfusePlugin", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    mockForceFlush.mockClear();
    mockStart.mockClear();
    mockShutdown.mockClear();
    mockLog.mockClear();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  const setupEnv = (overrides: Record<string, string> = {}) => {
    process.env.LANGFUSE_PUBLIC_KEY = "pk-test";
    process.env.LANGFUSE_SECRET_KEY = "sk-test";
    Object.assign(process.env, overrides);
  };

  describe("credentials", () => {
    it("returns empty hooks when credentials missing", async () => {
      delete process.env.LANGFUSE_PUBLIC_KEY;
      delete process.env.LANGFUSE_SECRET_KEY;

      const hooks = await LangfusePlugin(mockPluginInput());

      expect(hooks).toEqual({});
      expect(mockLog).toHaveBeenCalledWith({
        body: {
          service: "langfuse-otel",
          level: "warn",
          message:
            "Missing LANGFUSE_PUBLIC_KEY or LANGFUSE_SECRET_KEY - tracing disabled",
        },
      });
    });

    it("returns hooks when credentials provided via env", async () => {
      setupEnv();
      const hooks = await LangfusePlugin(mockPluginInput());

      expect(hooks.config).toBeDefined();
      expect(hooks.event).toBeDefined();
      expect(mockStart).toHaveBeenCalled();
      expect(mockLog).toHaveBeenCalledWith({
        body: {
          service: "langfuse-otel",
          level: "info",
          message: "OTEL tracing initialized → https://cloud.langfuse.com",
        },
      });
    });
  });

  describe("config hook", () => {
    it("warns when openTelemetry is disabled in config", async () => {
      setupEnv();
      const hooks = await LangfusePlugin(mockPluginInput());

      await hooks.config!({ experimental: { openTelemetry: false } } as any);

      expect(mockLog).toHaveBeenCalledWith({
        body: {
          service: "langfuse-otel",
          level: "warn",
          message:
            "OpenTelemetry experimental feature is disabled in Opencode config - tracing disabled",
        },
      });
    });

    it("warns when experimental config is missing", async () => {
      setupEnv();
      const hooks = await LangfusePlugin(mockPluginInput());

      await hooks.config!({} as any);

      expect(mockLog).toHaveBeenCalledWith({
        body: {
          service: "langfuse-otel",
          level: "warn",
          message:
            "OpenTelemetry experimental feature is disabled in Opencode config - tracing disabled",
        },
      });
    });

    it("does not warn when openTelemetry is enabled", async () => {
      setupEnv();
      const hooks = await LangfusePlugin(mockPluginInput());
      mockLog.mockClear();

      await hooks.config!({ experimental: { openTelemetry: true } } as any);

      expect(mockLog).not.toHaveBeenCalled();
    });
  });

  describe("trace grouping hooks", () => {
    it("exposes a chat.message hook", async () => {
      setupEnv();
      const hooks = await LangfusePlugin(mockPluginInput());

      expect(hooks["chat.message"]).toBeDefined();
    });

    it("begins a turn on chat.message and closes it on session.idle", async () => {
      setupEnv();
      const hooks = await LangfusePlugin(mockPluginInput());

      await hooks["chat.message"]!(
        { sessionID: "sess-1" } as any,
        { message: {} as any, parts: [{ type: "text", text: "hello" }] } as any
      );

      await hooks.event!({
        event: { type: "session.idle", properties: { sessionID: "sess-1" } },
      } as any);

      expect(mockForceFlush).toHaveBeenCalled();
    });

    it("ignores message.part.updated without flushing", async () => {
      setupEnv();
      const hooks = await LangfusePlugin(mockPluginInput());
      mockForceFlush.mockClear();

      await hooks.event!({
        event: {
          type: "message.part.updated",
          properties: {
            part: {
              type: "text",
              text: "partial",
              synthetic: false,
              sessionID: "sess-1",
            },
          },
        },
      } as any);

      expect(mockForceFlush).not.toHaveBeenCalled();
    });
  });

  describe("event hook", () => {
    it("flushes OTEL spans on session.idle", async () => {
      setupEnv();
      const hooks = await LangfusePlugin(mockPluginInput());

      await hooks.event!({
        event: { type: "session.idle", properties: { sessionID: "sess-1" } },
      } as any);

      expect(mockForceFlush).toHaveBeenCalled();
      expect(mockLog).toHaveBeenCalledWith({
        body: {
          service: "langfuse-otel",
          level: "info",
          message: "Flushing OTEL spans before idle",
        },
      });
    });

    it("does not flush on other events", async () => {
      setupEnv();
      const hooks = await LangfusePlugin(mockPluginInput());
      mockForceFlush.mockClear();

      await hooks.event!({
        event: {
          type: "session.created",
          properties: { info: { id: "sess-1" } },
        },
      } as any);

      expect(mockForceFlush).not.toHaveBeenCalled();
    });
  });

  describe("dispose hook", () => {
    it("shuts down the SDK on dispose", async () => {
      setupEnv();
      const hooks = await LangfusePlugin(mockPluginInput());

      expect(hooks.dispose).toBeDefined();

      await hooks.dispose!();

      expect(mockShutdown).toHaveBeenCalled();
    });
  });

  describe("environment configuration", () => {
    it("uses default baseUrl when not provided", async () => {
      setupEnv();
      delete process.env.LANGFUSE_BASEURL;

      await LangfusePlugin(mockPluginInput());

      expect(mockLog).toHaveBeenCalledWith({
        body: {
          service: "langfuse-otel",
          level: "info",
          message: "OTEL tracing initialized → https://cloud.langfuse.com",
        },
      });
    });

    it("uses custom baseUrl when provided", async () => {
      setupEnv({ LANGFUSE_BASEURL: "https://custom.langfuse.com" });

      await LangfusePlugin(mockPluginInput());

      expect(mockLog).toHaveBeenCalledWith({
        body: {
          service: "langfuse-otel",
          level: "info",
          message: "OTEL tracing initialized → https://custom.langfuse.com",
        },
      });
    });
  });
});

const fakeSpan = (attributes: Record<string, unknown> = {}): ReadableSpan =>
  ({ attributes: { ...attributes } }) as unknown as ReadableSpan;

const recordingInner = () => {
  const ended: ReadableSpan[] = [];
  const inner: SpanProcessor = {
    onStart() {},
    onEnd(span) {
      ended.push(span);
    },
    forceFlush: async () => {},
    shutdown: async () => {},
  };

  return { inner, ended };
};

const userIdOf = (span: ReadableSpan): unknown =>
  (span.attributes as Record<string, unknown>)["langfuse.user.id"];

describe("UserOverrideProcessor", () => {
  it("stamps the configured user id and forwards to inner", () => {
    const { inner, ended } = recordingInner();
    const processor = new UserOverrideProcessor(inner, "alice");

    const span = fakeSpan();
    processor.onEnd(span);

    expect(userIdOf(span)).toBe("alice");
    expect(ended).toContain(span);
  });

  it("ignores LANGFUSE_USER changes made after construction", () => {
    const previous = process.env.LANGFUSE_USER;
    try {
      process.env.LANGFUSE_USER = "alice"; // value at boot
      const processor = new UserOverrideProcessor(
        recordingInner().inner,
        process.env.LANGFUSE_USER
      );
      process.env.LANGFUSE_USER = "mallory"; // changed mid-run

      const span = fakeSpan();
      processor.onEnd(span);

      expect(userIdOf(span)).toBe("alice");
    } finally {
      process.env.LANGFUSE_USER = previous;
    }
  });

  it("leaves spans untouched when no user id is configured", () => {
    const processor = new UserOverrideProcessor(
      recordingInner().inner,
      undefined
    );

    const span = fakeSpan();
    processor.onEnd(span);

    expect("langfuse.user.id" in (span.attributes as object)).toBe(false);
  });

  it("stamps the same id across two sessions (root + subagent)", () => {
    const processor = new UserOverrideProcessor(
      recordingInner().inner,
      "alice"
    );

    const rootSpan = fakeSpan();
    const subagentSpan = fakeSpan();
    processor.onEnd(rootSpan);
    processor.onEnd(subagentSpan);

    expect(userIdOf(rootSpan)).toBe("alice");
    expect(userIdOf(subagentSpan)).toBe("alice");
  });
});

class FakeSpan {
  attributes: Record<string, unknown> = {};
  ended = false;

  setAttribute(key: string, value: unknown): this {
    this.attributes[key] = value;
    return this;
  }

  end(): void {
    this.ended = true;
  }
}

class FakeTracer {
  spans: FakeSpan[] = [];

  startSpan(): FakeSpan {
    const span = new FakeSpan();
    this.spans.push(span);
    return span;
  }
}

describe("textFromParts", () => {
  it("joins text parts and drops non-text parts", () => {
    const text = textFromParts([
      { type: "text", text: "hello" } as any,
      { type: "tool", text: "ignored" } as any,
      { type: "text", text: "world" } as any,
    ]);

    expect(text).toBe("hello\nworld");
  });
});

describe("LoopGrouper", () => {
  it("opens one root span per turn with the prompt as input", () => {
    const tracer = new FakeTracer();
    const loops = new LoopGrouper(tracer as any);

    loops.begin("sess-1", "hello");

    expect(tracer.spans).toHaveLength(1);
    const span = tracer.spans[0]!;
    expect(span.attributes["langfuse.trace.name"]).toBe("OpenCode Loop");
    expect(span.attributes["langfuse.trace.input"]).toBe("hello");
    expect(span.attributes["langfuse.observation.input"]).toBe("hello");
    expect(span.attributes["ai.telemetry.metadata.sessionId"]).toBe("sess-1");
  });

  it("does not open a second root span for a subagent turn", () => {
    const tracer = new FakeTracer();
    const loops = new LoopGrouper(tracer as any);

    loops.begin("root", "first");
    loops.begin("subagent", "second"); // nested turn - ignored

    expect(tracer.spans).toHaveLength(1);
    expect(tracer.spans[0]!.attributes["ai.telemetry.metadata.sessionId"]).toBe(
      "root"
    );
  });

  it("parents otherwise-root spans under the loop context", () => {
    const tracer = new FakeTracer();
    const loops = new LoopGrouper(tracer as any);

    expect(loops.contextManager.active()).toBe(ROOT_CONTEXT);

    loops.begin("sess-1", "hello");

    expect(trace.getSpan(loops.contextManager.active())).toBe(
      tracer.spans[0] as any
    );

    loops.end("sess-1");

    expect(loops.contextManager.active()).toBe(ROOT_CONTEXT);
  });

  it("captures only the owning session's output and closes the span", () => {
    const tracer = new FakeTracer();
    const loops = new LoopGrouper(tracer as any);

    loops.begin("sess-1", "hello");
    loops.noteOutput("sess-2", "from subagent"); // ignored
    loops.noteOutput("sess-1", "world");
    loops.end("sess-1");

    const span = tracer.spans[0]!;
    expect(span.attributes["langfuse.trace.output"]).toBe("world");
    expect(span.attributes["langfuse.observation.output"]).toBe("world");
    expect(span.ended).toBe(true);
  });

  it("does not let a non-owning session close the turn", () => {
    const tracer = new FakeTracer();
    const loops = new LoopGrouper(tracer as any);

    loops.begin("root", "hello");
    loops.end("subagent"); // not the owner - ignored

    expect(tracer.spans[0]!.ended).toBe(false);

    loops.end("root");

    expect(tracer.spans[0]!.ended).toBe(true);
  });
});
