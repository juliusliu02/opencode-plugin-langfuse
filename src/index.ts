import { LangfuseSpanProcessor } from "@langfuse/otel";
import type { Plugin } from "@opencode-ai/plugin";
import { NodeSDK } from "@opentelemetry/sdk-node";
import {
  ROOT_CONTEXT,
  trace,
  type Context,
  type Span as ApiSpan,
  type Tracer,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import type {
  ReadableSpan,
  Span,
  SpanProcessor,
} from "@opentelemetry/sdk-trace-base";

// Tracer name Langfuse treats as its own, so our loop-root span passes the
// default export filter.
const LANGFUSE_TRACER_NAME = "langfuse-sdk";

export function textFromParts(parts: Array<{ type: string }>): string {
  return parts
    .filter(
      (part): part is { type: "text"; text: string } => part.type === "text"
    )
    .map((part) => (part as { text: string }).text)
    .join("\n");
}

/**
 * Wraps a span processor and stamps a fixed Langfuse user id on every span.
 *
 * The id is captured at construction, so it never tracks later env changes.
 */
export class UserOverrideProcessor implements SpanProcessor {
  constructor(
    private readonly inner: SpanProcessor,
    private readonly userId: string | undefined
  ) {}

  onStart(span: Span, ctx: Context): void {
    this.inner.onStart(span, ctx);
  }

  onEnd(span: ReadableSpan): void {
    if (this.userId) {
      (span.attributes as Record<string, unknown>)["langfuse.user.id"] =
        this.userId;
    }

    this.inner.onEnd(span);
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush();
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }
}

class LoopContextManager extends AsyncLocalStorageContextManager {
  constructor(private readonly getLoopContext: () => Context | undefined) {
    super();
  }

  // Use the loop context as the root for otherwise-top-level spans.
  override active(): Context {
    const current = super.active();

    if (current === ROOT_CONTEXT) {
      return this.getLoopContext() ?? current;
    }

    return current;
  }
}

/**
 * Groups one user turn into a single Langfuse trace.
 *
 * opencode starts each LLM call as a root span, so without this every call
 * becomes its own trace. We open one root span per turn and parent all
 * otherwise-root spans under it (via contextManager), capturing the prompt as
 * input and the final assistant text as output.
 */
export class LoopGrouper {
  private rootSpan: ApiSpan | undefined;
  private loopContext: Context | undefined;
  private rootSessionId: string | undefined;
  private output = "";

  readonly contextManager = new LoopContextManager(() => this.loopContext);

  constructor(
    private readonly tracer: Tracer = trace.getTracer(LANGFUSE_TRACER_NAME)
  ) {}

  begin(sessionId: string, input: string): void {
    if (this.rootSpan) return; // already in a turn (e.g. a subagent)

    this.rootSessionId = sessionId;
    this.output = "";

    // Start from ROOT_CONTEXT so this span is a true root (the Langfuse trace).
    this.rootSpan = this.tracer.startSpan(
      "OpenCode Loop",
      undefined,
      ROOT_CONTEXT
    );
    this.rootSpan.setAttribute("langfuse.trace.name", "OpenCode Loop");
    this.rootSpan.setAttribute("langfuse.trace.input", input);
    this.rootSpan.setAttribute("langfuse.observation.input", input);
    this.rootSpan.setAttribute("ai.telemetry.metadata.sessionId", sessionId);

    this.loopContext = trace.setSpan(ROOT_CONTEXT, this.rootSpan);
  }

  // Keep the latest assistant text for the owning session as the trace output.
  noteOutput(sessionId: string, text: string): void {
    if (sessionId === this.rootSessionId) {
      this.output = text;
    }
  }

  // Close the turn. With a sessionId, only the session that opened it may close
  // it (so a subagent going idle does not). With no argument, force-close at
  // teardown.
  end(sessionId?: string): void {
    if (!this.rootSpan) return;
    if (sessionId !== undefined && sessionId !== this.rootSessionId) return;

    this.rootSpan.setAttribute("langfuse.trace.output", this.output);
    this.rootSpan.setAttribute("langfuse.observation.output", this.output);
    this.rootSpan.end();

    this.reset();
  }

  private reset(): void {
    this.rootSpan = undefined;
    this.loopContext = undefined;
    this.rootSessionId = undefined;
    this.output = "";
  }
}

export const LangfusePlugin: Plugin = async ({ client }) => {
  const publicKey = process.env.LANGFUSE_PUBLIC_KEY;
  const secretKey = process.env.LANGFUSE_SECRET_KEY;
  const baseUrl = process.env.LANGFUSE_BASEURL ?? "https://cloud.langfuse.com";
  const environment = process.env.LANGFUSE_ENVIRONMENT ?? "development";

  const log = (level: "info" | "warn" | "error", message: string) => {
    client.app.log({
      body: { service: "langfuse-otel", level, message },
    });
  };

  if (!publicKey || !secretKey) {
    log(
      "warn",
      "Missing LANGFUSE_PUBLIC_KEY or LANGFUSE_SECRET_KEY - tracing disabled"
    );
    return {};
  }

  // Build the tracing pipeline: loop grouping supplies the context manager and
  // the user override stamps the configured user id on every exported span.
  const base = new LangfuseSpanProcessor({
    publicKey,
    secretKey,
    baseUrl,
    environment,
  });
  const processor = new UserOverrideProcessor(base, process.env.LANGFUSE_USER);
  const loops = new LoopGrouper();

  const sdk = new NodeSDK({
    spanProcessors: [processor],
    contextManager: loops.contextManager,
  });

  sdk.start();
  log("info", `OTEL tracing initialized → ${baseUrl}`);

  return {
    config: async (config) => {
      if (!config.experimental?.openTelemetry) {
        log(
          "warn",
          "OpenTelemetry experimental feature is disabled in Opencode config - tracing disabled"
        );
      }
    },

    "chat.message": async (input, output) => {
      loops.begin(input.sessionID, textFromParts(output.parts));
    },

    event: async ({ event }) => {
      // Track the latest assistant text as the trace output.
      if (event.type === "message.part.updated") {
        const part = event.properties.part;
        if (part.type === "text" && !part.synthetic) {
          loops.noteOutput(part.sessionID, part.text);
        }
        return;
      }

      if (event.type === "session.idle") {
        log("info", "Flushing OTEL spans before idle");
        loops.end(event.properties.sessionID);
        await processor.forceFlush(); // Flushes the trace to Langfuse
      }
    },

    // Awaited by opencode at teardown, unlike the event hook (best effort).
    dispose: async () => {
      loops.end();
      await sdk.shutdown(); // Flushes the trace to Langfuse
    },
  };
};
