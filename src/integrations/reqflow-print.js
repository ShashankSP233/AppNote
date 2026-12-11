import { httpError } from '../middleware.js';

const DEFAULT_API_BASE_URL = 'https://reqflow.dhartidredging.com/api';

export async function fetchReqflowRequisitionPrint(requisitionId) {
  const baseUrl = (process.env.REQFLOW_API_BASE_URL || DEFAULT_API_BASE_URL).replace(/\/+$/, '');
  const apiKey = process.env.APPNOTE_REQFLOW_DOWNLOAD_API_KEY;
  if (!apiKey || apiKey.length < 32) {
    throw httpError(503, 'Reqflow print access is not configured. Set APPNOTE_REQFLOW_DOWNLOAD_API_KEY in AppNote and Reqflow.');
  }

  const timeoutMs = Math.max(1000, Number(process.env.REQFLOW_PRINT_TIMEOUT_MS) || 30000);
  let response;
  try {
    response = await fetch(`${baseUrl}/requisitions/${encodeURIComponent(requisitionId)}/download`, {
      headers: { 'x-appnote-api-key': apiKey, accept: 'application/pdf' },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw httpError(504, 'Reqflow took too long to generate the requisition print. Try downloading the PDF again.');
    }
    throw httpError(502, `Could not reach Reqflow to generate Annexure A: ${error.message}`);
  }

  if (!response.ok) {
    let reason = '';
    try {
      const body = await response.json();
      reason = body.error || body.message || '';
    } catch { /* Reqflow may return a plain-text gateway error. */ }
    throw httpError(502, `Reqflow could not generate the requisition print (${response.status})${reason ? `: ${reason}` : '.'}`);
  }

  if (!response.headers.get('content-type')?.toLowerCase().includes('application/pdf')) {
    throw httpError(502, 'Reqflow did not return a PDF requisition print.');
  }

  const pdf = Buffer.from(await response.arrayBuffer());
  const maxBytes = Math.max(1, Number(process.env.REQFLOW_PRINT_MAX_MB) || 25) * 1024 * 1024;
  if (!pdf.length || pdf.length > maxBytes) {
    throw httpError(pdf.length ? 413 : 502, pdf.length
      ? `The Reqflow requisition print exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`
      : 'Reqflow returned an empty requisition print.');
  }
  return pdf;
}
