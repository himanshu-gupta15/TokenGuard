import type { RequestHandler } from 'express';
import { errors } from '../errors.js';

export interface DrainState {
  isDraining(): boolean;
}

/** While shutting down, refuse new work on kept-alive connections and ask the client to reconnect elsewhere. */
export function rejectWhileDraining(state: DrainState): RequestHandler {
  return (_req, res, next) => {
    if (!state.isDraining()) return next();
    res.setHeader('Connection', 'close');
    next(errors.unavailable('The server is shutting down. Please retry.', 'server_shutting_down'));
  };
}
