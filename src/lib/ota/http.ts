import { NextResponse } from 'next/server';

import { OtaError } from './github';

export function otaJson(payload: unknown, status = 200): NextResponse {
  const response = NextResponse.json(payload, { status });
  response.headers.set(
    'Cache-Control',
    'no-store, no-cache, max-age=0, must-revalidate',
  );
  response.headers.set('Access-Control-Allow-Origin', '*');
  response.headers.set('Access-Control-Allow-Headers', 'Range, Content-Type');
  response.headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  return response;
}

export function otaErrorResponse(error: unknown): NextResponse {
  if (error instanceof OtaError) {
    return otaJson(
      { ok: false, error: { code: error.code, message: error.message } },
      error.status,
    );
  }

  return otaJson(
    {
      ok: false,
      error: {
        code: 'OTA_INTERNAL_ERROR',
        message: error instanceof Error ? error.message : '未知错误',
      },
    },
    500,
  );
}
