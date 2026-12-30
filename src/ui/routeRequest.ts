import type http from 'node:http';

export interface RouteRequest {
  method: string;
  parts: readonly string[];
  url: URL;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  id?: string;
  action?: string;
}
