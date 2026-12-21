import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

type SdkTransport = Pick<Transport, "start" | "send" | "close"> & {
  onclose?: Transport["onclose"];
  onerror?: Transport["onerror"];
  onmessage?: Transport["onmessage"];
  setProtocolVersion?: Transport["setProtocolVersion"];
};

// MCP v1's optional accessor declarations are incompatible with exactOptionalPropertyTypes.
export function statelessTransport(underlying: SdkTransport): Transport {
  const transport: Transport = {
    start: () => underlying.start(),
    send: (message, options) => underlying.send(message, options),
    close: () => underlying.close(),
  };
  underlying.onclose = () => transport.onclose?.();
  underlying.onerror = (error) => transport.onerror?.(error);
  underlying.onmessage = (message, extra) => transport.onmessage?.(message, extra);
  const setProtocolVersion = underlying.setProtocolVersion?.bind(underlying);
  if (setProtocolVersion) transport.setProtocolVersion = setProtocolVersion;
  return transport;
}
