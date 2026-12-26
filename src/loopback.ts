/** Plain http is safe only when the traffic never leaves this computer. */
export const isLoopback = (url: URL) =>
  url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
