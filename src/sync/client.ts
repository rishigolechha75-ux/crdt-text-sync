/**
 * SyncClient: keeps a Replica in sync with the relay over a WebSocket.
 *
 * Works with the browser WebSocket and with the `ws` package (both expose
 * send/close/binaryType and onopen/onmessage/onclose). Offline editing needs
 * no outbox: local ops are already in the replica's log, and on reconnect the
 * server's version vector tells us exactly which ones it has not seen.
 */
import type { Op, Patch } from "../crdt/types.js";
import { Replica } from "./replica.js";
import { decodeMessage, encodeMessage } from "./protocol.js";

/** The subset of the WebSocket API the client uses. */
export interface SocketLike {
  binaryType: string;
  readyState: number;
  send(data: Uint8Array): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export type Status = "offline" | "connecting" | "online";

export interface SyncClientEvents {
  /** Remote changes were applied; patches are in application order. */
  onRemote?: (patches: Patch[]) => void;
  onStatus?: (s: Status) => void;
  onError?: (reason: string) => void;
}

const OPEN = 1;

export class SyncClient {
  private socket: SocketLike | null = null;
  private synced = false;
  status: Status = "offline";
  /** Bytes sent and received, for the UI and the benchmarks. */
  bytesOut = 0;
  bytesIn = 0;

  constructor(
    readonly replica: Replica,
    readonly doc: string,
    private readonly connectFn: () => SocketLike,
    private readonly events: SyncClientEvents = {},
  ) {}

  connect(): void {
    if (this.socket) return;
    const s = this.connectFn();
    s.binaryType = "arraybuffer";
    this.socket = s;
    this.setStatus("connecting");
    s.onopen = () => this.send({ type: "hello", doc: this.doc, algorithm: this.replica.algorithm, vv: this.replica.versionVector() });
    s.onmessage = (ev) => this.handle(toBytes(ev.data));
    s.onclose = () => {
      if (this.socket === s) this.dropSocket();
    };
    s.onerror = () => {};
  }

  disconnect(): void {
    const s = this.socket;
    this.dropSocket();
    s?.close();
  }

  insert(index: number, text: string): Op[] {
    return this.publish(this.replica.insert(index, text));
  }

  delete(index: number, len: number): Op[] {
    return this.publish(this.replica.delete(index, len));
  }

  private publish(ops: Op[]): Op[] {
    if (this.synced && ops.length > 0) this.send({ type: "ops", ops });
    return ops;
  }

  private handle(bytes: Uint8Array): void {
    this.bytesIn += bytes.length;
    let msg;
    try {
      msg = decodeMessage(bytes);
    } catch (e) {
      this.events.onError?.(`bad message from server: ${(e as Error).message}`);
      return;
    }
    if (msg.type === "welcome") {
      const patches = this.replica.receive(msg.ops);
      if (patches.length) this.events.onRemote?.(patches);
      const missing = this.replica.deltaFor(msg.vv);
      if (missing.length) this.send({ type: "ops", ops: missing });
      this.synced = true;
      this.setStatus("online");
    } else if (msg.type === "ops") {
      const patches = this.replica.receive(msg.ops);
      if (patches.length) this.events.onRemote?.(patches);
    } else if (msg.type === "error") {
      this.events.onError?.(msg.reason);
    }
  }

  private send(m: Parameters<typeof encodeMessage>[0]): void {
    if (!this.socket || this.socket.readyState !== OPEN) return;
    const bytes = encodeMessage(m);
    this.bytesOut += bytes.length;
    this.socket.send(bytes);
  }

  private dropSocket(): void {
    this.socket = null;
    this.synced = false;
    this.setStatus("offline");
  }

  private setStatus(s: Status): void {
    this.status = s;
    this.events.onStatus?.(s);
  }
}

function toBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw new Error("unexpected frame type");
}
