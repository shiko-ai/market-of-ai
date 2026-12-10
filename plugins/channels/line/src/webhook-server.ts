import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { z } from "@vortex-of-ai/ai-tide-core";
import { LINE_MESSAGE_ID_RE, lineUserIdSchema } from "./types.js";

const WEBHOOK_HOST = "127.0.0.1";
const MAX_BODY_BYTES = 1024 * 1024;

const messageEventSchema = z.object({
  type: z.literal("message"),
  mode: z.enum(["active", "standby"]).optional(),
  webhookEventId: z.string().optional(),
  replyToken: z.string().optional(),
  source: z.object({ type: z.literal("user"), userId: lineUserIdSchema }),
  message: z.object({
    type: z.string(),
    id: z.string().regex(LINE_MESSAGE_ID_RE),
    text: z.string().optional(),
    quoteToken: z.string().optional(),
    fileName: z.string().optional(), fileSize: z.number().nonnegative().optional(), duration: z.number().nonnegative().optional(),
    contentProvider: z.object({ type: z.string() }).optional(),
  }),
});
export type LineMessage = z.infer<typeof messageEventSchema>;
const envelopeSchema = z.object({ events: z.array(z.unknown()) });

interface WebhookOptions {
  port: number;
  path: string;
  secret: string;
  onState(state: "connected" | "error", reason?: string, code?: string): void;
  /** A signed LINE request actually reached this listener, which is the only proof the public entry works. */
  onVerified?(): void;
  onMessage(event: LineMessage): void;
}

export function webhookUrl(port: number, path: string): string {
  return `http://${WEBHOOK_HOST}:${port}${path}`;
}

export function startWebhook({ port, path, secret, onState, onVerified, onMessage }: WebhookOptions) {
  const server = createServer((request, response) => {
    request.on("error", () => response.destroy());
    const pathname = request.url?.split("?", 1)[0];
    if (pathname !== path) {
      response.writeHead(404).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    const header = request.headers["x-line-signature"];
    if (typeof header !== "string") {
      response.writeHead(401).end();
      return;
    }

    const chunks: Buffer[] = [];
    let length = 0;
    request.on("data", (chunk: Buffer) => {
      if (response.writableEnded) return;
      length += chunk.length;
      if (length > MAX_BODY_BYTES) {
        chunks.length = 0;
        response.writeHead(413, { Connection: "close" }).end();
      } else {
        chunks.push(chunk);
      }
    });
    request.on("end", () => {
      if (response.writableEnded) return;
      const raw = Buffer.concat(chunks, length);
      const expected = Buffer.from(createHmac("sha256", secret).update(raw).digest("base64"));
      const signature = Buffer.from(header);
      if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) {
        response.writeHead(401).end();
        return;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(raw.toString("utf8"));
      } catch {
        response.writeHead(400).end();
        return;
      }
      const result = envelopeSchema.safeParse(payload);
      if (!result.success) {
        response.writeHead(400).end();
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" }).end("{}");
      onVerified?.();
      if (!result.data.events.length) return;
      setImmediate(() => {
        for (const raw of result.data.events) {
          const event = messageEventSchema.safeParse(raw);
          if (event.success && event.data.mode !== "standby") onMessage(event.data);
        }
      });
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.on("error", (error: NodeJS.ErrnoException) => {
    onState("error", error.code === "EADDRINUSE" ? `LINE Webhook 端口 ${port} 已被占用。` : error.message, error.code);
  });
  server.listen(port, WEBHOOK_HOST, () => onState("connected"));
  return {
    get port() {
      const address = server.address();
      return typeof address === "object" && address ? address.port : port;
    },
    get url() {
      return webhookUrl(this.port, path);
    },
    close(): Promise<void> {
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
