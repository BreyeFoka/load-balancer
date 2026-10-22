/**
 * @balancer/proxy-tcp — the L4 data plane.
 *
 * Binds `protocol: tcp` listeners from a `Balancer` and proxies raw
 * connections through them: backend selection, retry-before-data-exchange,
 * PROXY protocol, idle timeouts, and outcome reporting back into the pool's
 * health model. No parsing of what flows through the pipe — that's the line
 * between this and `@balancer/proxy-http`.
 */

export { TcpListener, type TcpListenerConfig, type TcpListenerOptions } from './server.ts';
export { handleConnection, type HandleConnectionOptions, type ConnectionCloseInfo } from './connection.ts';
export { connectAttempt, type ConnectResult, type ConnectAttemptOptions } from './connect.ts';
export { proxyProtocolV1Header, type ProxyProtocolAddresses } from './proxy-protocol.ts';
