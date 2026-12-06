import { backoffDelay, type ClientFrame, PING, type ServerFrame } from "@slick/shared";
import { useCallback, useEffect, useReducer, useRef } from "react";
import type { Api } from "./api.ts";
import { channelReducer, initialChannelState, lastSeqOf, TYPING_MS } from "./channelState.ts";

/** Minimal socket surface; the browser WebSocket fits, tests pass a fake. */
export interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
}
export type OpenSocket = (channel: string) => SocketLike;

export const browserSocket: OpenSocket = (channel) => {
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  return new WebSocket(`${scheme}://${location.host}/ws/channels/${encodeURIComponent(channel)}`) as SocketLike;
};

const KEEPALIVE_MS = 30_000;

/**
 * Live view of one channel: loads the latest page over REST, then follows the
 * channel's WebSocket, reconnecting with backoff and resuming from the last seq.
 */
export function useChannel(api: Api, channel: string, openSocket: OpenSocket = browserSocket) {
  const [state, dispatch] = useReducer(channelReducer, initialChannelState);
  const stateRef = useRef(state);
  stateRef.current = state;
  const socketRef = useRef<SocketLike | null>(null);

  useEffect(() => {
    let closed = false;
    let attempt = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let keepAlive: ReturnType<typeof setInterval> | undefined;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    let lastTyping = 0;
    dispatch({ type: "connection", connection: "connecting" });

    api.latest(channel).then(
      ({ messages }) => !closed && dispatch({ type: "loaded", messages }),
      () => {},
    );

    const connect = () => {
      const ws = openSocket(channel);
      socketRef.current = ws;
      ws.onopen = () => {
        attempt = 0;
        keepAlive = setInterval(() => ws.readyState === 1 && ws.send(PING), KEEPALIVE_MS);
      };
      ws.onmessage = (e) => {
        if (e.data === "pong") return;
        const frame = JSON.parse(String(e.data)) as ServerFrame;
        if (frame.type === "ready") {
          const seen = lastSeqOf(stateRef.current);
          if (seen > 0 && frame.lastSeq > seen) ws.send(JSON.stringify({ type: "resume", afterSeq: seen }));
        }
        if (frame.type === "typing") {
          // Each typing frame gets a fresh stamp; its expiry only removes that exact entry.
          lastTyping = Math.max(Date.now(), lastTyping + 1);
          const at = lastTyping;
          const memberId = frame.memberId;
          dispatch({ type: "frame", frame, at });
          const timer = setTimeout(() => {
            timers.delete(timer);
            dispatch({ type: "typing.expire", memberId, at });
          }, TYPING_MS);
          timers.add(timer);
          return;
        }
        dispatch({ type: "frame", frame });
      };
      ws.onclose = () => {
        clearInterval(keepAlive);
        if (closed) return;
        dispatch({ type: "connection", connection: "offline" });
        retry = setTimeout(connect, backoffDelay(attempt++));
      };
    };
    connect();

    return () => {
      closed = true;
      clearTimeout(retry);
      clearInterval(keepAlive);
      for (const t of timers) clearTimeout(t);
      socketRef.current?.close(1000, "leaving channel");
      socketRef.current = null;
    };
  }, [api, channel, openSocket]);

  const send = useCallback((frame: ClientFrame) => {
    const ws = socketRef.current;
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(frame));
  }, []);

  return { state, send, dispatch };
}
