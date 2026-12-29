import { NextRequest, NextResponse } from 'next/server';
import { ZodError } from 'zod';
import { logger } from './logger';

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export type RouteHandler<T = unknown> = (
  req: NextRequest,
  ctx: T
) => Promise<Response> | Response;

function extractPrismaErrorCode(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const record = err as { code?: unknown; cause?: unknown };
  if (typeof record.code === 'string') return record.code;
  if (record.cause && typeof record.cause === 'object') {
    const causeCode = (record.cause as { code?: unknown }).code;
    if (typeof causeCode === 'string') return causeCode;
  }
  return null;
}

export function withErrorHandling<T = unknown>(
  handler: (req: NextRequest, ctx: T) => Promise<Response> | Response
): (req: NextRequest, ctx: T) => Promise<Response> {
  return async (req: NextRequest, ctx: T): Promise<Response> => {
    try {
      return await handler(req, ctx);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        if (err.status >= 500) {
          logger.error({
            msg: err.message,
            code: err.code,
            status: err.status,
            path: req?.nextUrl?.pathname,
          });
          // Never leak raw internal error messages or stack details on 5xx responses
          return NextResponse.json(
            {
              errorCode: err.code || 'INTERNAL_ERROR',
              error: {
                code: err.code || 'INTERNAL_ERROR',
                message: 'Internal server error',
              },
            },
            { status: err.status }
          );
        }
        return NextResponse.json(
          {
            errorCode: err.code,
            error: {
              code: err.code,
              message: err.message,
              ...(err.details ? { details: err.details } : {}),
            },
          },
          { status: err.status }
        );
      }

      if (err instanceof ZodError) {
        return NextResponse.json(
          {
            errorCode: 'VALIDATION_ERROR',
            error: {
              code: 'VALIDATION_ERROR',
              message: 'Invalid input data',
              details: err.flatten().fieldErrors,
            },
          },
          { status: 400 }
        );
      }

      if (err instanceof SyntaxError && /json/i.test(err.message)) {
        return NextResponse.json(
          {
            errorCode: 'INVALID_JSON',
            error: {
              code: 'INVALID_JSON',
              message: 'Invalid JSON request body',
            },
          },
          { status: 400 }
        );
      }

      const dbCode = extractPrismaErrorCode(err);
      if (dbCode === 'P2002') {
        return NextResponse.json(
          {
            errorCode: 'CONFLICT',
            error: {
              code: 'CONFLICT',
              message: 'Resource already exists or conflicts with an active record',
            },
          },
          { status: 409 }
        );
      }
      if (dbCode === '40P01' || dbCode === 'P2034') {
        return NextResponse.json(
          {
            errorCode: 'CONCURRENT_CONFLICT',
            error: {
              code: 'CONCURRENT_CONFLICT',
              message: 'Concurrent update conflict, please retry',
            },
          },
          { status: 409 }
        );
      }
      if (dbCode === 'P2025') {
        return NextResponse.json(
          {
            errorCode: 'NOT_FOUND',
            error: {
              code: 'NOT_FOUND',
              message: 'Requested record was not found',
            },
          },
          { status: 404 }
        );
      }

      const message = err instanceof Error ? err.message : 'Internal server error';
      logger.error({
        msg: 'Unhandled error in API route',
        error: message,
        path: req?.nextUrl?.pathname,
      });

      return NextResponse.json(
        {
          errorCode: 'INTERNAL_ERROR',
          error: {
            code: 'INTERNAL_ERROR',
            message: 'Internal server error',
          },
        },
        { status: 500 }
      );
    }
  };
}
