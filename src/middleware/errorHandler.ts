import type { NextFunction, Request, Response } from 'express'

import { isAppError } from '../lib/errors.js'

export function errorHandler(
    err: unknown,
    _req: Request,
    res: Response,
    _next: NextFunction,
) {
    if (isAppError(err)) {
        res.status(err.statusCode).json({
            error: { code: err.code, message: err.message },
        })
        return
    }

    // Parser and upstream errors can carry request bodies and credentials.
    const route = _req.route?.path
    console.error('INTERNAL_ERROR', {
        method: _req.method,
        route: typeof route === 'string' ? route : 'unmatched',
    })
    res.status(500).json({
        error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    })
}

export function notFoundHandler(_req: Request, res: Response) {
    res.status(404).json({
        error: { code: 'NOT_FOUND', message: 'Route not found' },
    })
}
