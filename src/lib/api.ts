import { NextResponse } from 'next/server';

/**
 * Guarantee that a route handler answers with JSON, whatever happens inside it.
 *
 * An exception escaping a handler produces a 500 with an empty body, which the
 * browser can only report as "Unexpected end of JSON input" — a message that
 * says nothing about the actual problem and sends you looking in the wrong
 * place. This has bitten twice now, both times because a throwing call was
 * added *before* the handler's own try block, so the fix belongs at the
 * boundary rather than in each handler's error handling.
 */
export function jsonRoute<Args extends unknown[]>(
  handler: (...args: Args) => Promise<Response>,
  /** Extra fields to merge into the error body, for clients that expect them. */
  errorShape: Record<string, unknown> = {},
) {
  return async (...args: Args): Promise<Response> => {
    try {
      return await handler(...args);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[api] unhandled error:', err);
      return NextResponse.json({ ...errorShape, error: message }, { status: 500 });
    }
  };
}
