export class WorkspaceAuthError extends Error {
  status: number;
  constructor(message: string, status = 401) {
    super(message);
    this.name = 'WorkspaceAuthError';
    this.status = status;
  }
}

export interface DriveSpreadsheetFile {
  id: string;
  name: string;
  modifiedTime?: string;
  webViewLink?: string;
  ownerName?: string;
}

export interface SpreadsheetTabMeta {
  sheetId: number;
  title: string;
  rowCount: number;
  columnCount: number;
}

export interface SpreadsheetMeta {
  spreadsheetId: string;
  title: string;
  spreadsheetUrl: string;
  sheets: SpreadsheetTabMeta[];
}

export interface SheetTableData {
  range: string;
  headers: string[];
  rows: Array<Record<string, string>>;
  rawValues: string[][];
}

function escapeSheetTitle(title: string): string {
  return `'${title.replace(/'/g, "''")}'`;
}

function escapeDriveQuery(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export function extractSpreadsheetId(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return '';
  const urlMatch = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (urlMatch?.[1]) return urlMatch[1];
  if (/^[a-zA-Z0-9-_]{20,}$/.test(trimmed)) return trimmed;
  return '';
}

async function googleFetch<T>(accessToken: string, url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers || {}),
    },
  });

  if (res.status === 401) {
    throw new WorkspaceAuthError('Your Google Sheets session expired. Reconnect with Google to continue.', 401);
  }
  if (res.status === 403) {
    const errJson = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    const msg = errJson?.error?.message || 'Permission denied by Google Drive/Sheets. Reconnect and grant access.';
    throw new WorkspaceAuthError(msg, 403);
  }
  if (!res.ok) {
    const errJson = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new Error(errJson?.error?.message || `Google Sheets request failed (${res.status}).`);
  }
  if (res.status === 204) return {} as T;
  return (await res.json()) as T;
}

export async function listGoogleSpreadsheets(
  accessToken: string,
  searchQuery = ''
): Promise<DriveSpreadsheetFile[]> {
  const clauses = [
    "mimeType='application/vnd.google-apps.spreadsheet'",
    'trashed=false',
  ];
  const cleanSearch = searchQuery.trim();
  if (cleanSearch) {
    clauses.push(`name contains '${escapeDriveQuery(cleanSearch)}'`);
  }
  const params = new URLSearchParams({
    q: clauses.join(' and '),
    pageSize: '40',
    orderBy: 'modifiedTime desc',
    fields: 'files(id,name,modifiedTime,webViewLink,owners(displayName))',
  });
  const data = await googleFetch<{
    files?: Array<{
      id: string;
      name: string;
      modifiedTime?: string;
      webViewLink?: string;
      owners?: Array<{ displayName?: string }>;
    }>;
  }>(accessToken, `https://www.googleapis.com/drive/v3/files?${params.toString()}`);

  return (data.files || []).map((f) => ({
    id: f.id,
    name: f.name,
    modifiedTime: f.modifiedTime,
    webViewLink: f.webViewLink || `https://docs.google.com/spreadsheets/d/${f.id}/edit`,
    ownerName: f.owners?.[0]?.displayName,
  }));
}

export async function getSpreadsheetMeta(
  accessToken: string,
  spreadsheetId: string
): Promise<SpreadsheetMeta> {
  const params = new URLSearchParams({
    fields: 'spreadsheetId,properties.title,spreadsheetUrl,sheets.properties(sheetId,title,gridProperties)',
  });
  const data = await googleFetch<{
    spreadsheetId?: string;
    spreadsheetUrl?: string;
    properties?: { title?: string };
    sheets?: Array<{
      properties?: {
        sheetId?: number;
        title?: string;
        gridProperties?: { rowCount?: number; columnCount?: number };
      };
    }>;
  }>(
    accessToken,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?${params.toString()}`
  );

  return {
    spreadsheetId: data.spreadsheetId || spreadsheetId,
    title: data.properties?.title || 'Untitled Spreadsheet',
    spreadsheetUrl:
      data.spreadsheetUrl || `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
    sheets: (data.sheets || []).map((s, idx) => ({
      sheetId: s.properties?.sheetId ?? idx,
      title: s.properties?.title || `Tab ${idx + 1}`,
      rowCount: s.properties?.gridProperties?.rowCount ?? 0,
      columnCount: s.properties?.gridProperties?.columnCount ?? 0,
    })),
  };
}

export async function readSheetValues(
  accessToken: string,
  spreadsheetId: string,
  sheetTitle: string,
  maxRows = 10000
): Promise<SheetTableData> {
  const range = `${escapeSheetTitle(sheetTitle)}!A1:AZ${Math.max(2, maxRows + 1)}`;
  const params = new URLSearchParams({
    majorDimension: 'ROWS',
    valueRenderOption: 'FORMATTED_VALUE',
  });
  const data = await googleFetch<{
    range?: string;
    values?: string[][];
  }>(
    accessToken,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?${params.toString()}`
  );

  const rawValues = (data.values || []).map((r) => r.map((cell) => String(cell ?? '').trim()));
  if (rawValues.length === 0) {
    return { range: data.range || range, headers: [], rows: [], rawValues: [] };
  }

  const seenHeaders = new Map<string, number>();
  const headers = rawValues[0].map((h, idx) => {
    const base = h || `Column ${idx + 1}`;
    const count = seenHeaders.get(base) || 0;
    seenHeaders.set(base, count + 1);
    return count === 0 ? base : `${base} (${count + 1})`;
  });

  const rows: Array<Record<string, string>> = [];
  for (let i = 1; i < rawValues.length; i++) {
    const r = rawValues[i];
    if (!r || r.every((c) => !c)) continue;
    const obj: Record<string, string> = {};
    headers.forEach((header, idx) => {
      obj[header] = r[idx] || '';
    });
    rows.push(obj);
  }

  return { range: data.range || range, headers, rows, rawValues };
}

export async function createSpreadsheetWithData(
  accessToken: string,
  title: string,
  tabTitle: string,
  headers: string[],
  rows: string[][]
): Promise<{ spreadsheetId: string; spreadsheetUrl: string; title: string }> {
  const safeTab = (tabTitle.trim() || 'CRM Data').slice(0, 80);
  const created = await googleFetch<{
    spreadsheetId: string;
    spreadsheetUrl?: string;
    properties?: { title?: string };
  }>(accessToken, 'https://sheets.googleapis.com/v4/spreadsheets', {
    method: 'POST',
    body: JSON.stringify({
      properties: { title: title.trim() || 'Renova CRM Export' },
      sheets: [
        {
          properties: {
            title: safeTab,
          },
        },
      ],
    }),
  });

  const values = [headers, ...rows];
  const range = `${escapeSheetTitle(safeTab)}!A1`;
  await googleFetch(
    accessToken,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(created.spreadsheetId)}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`,
    {
      method: 'PUT',
      body: JSON.stringify({ values }),
    }
  );

  return {
    spreadsheetId: created.spreadsheetId,
    spreadsheetUrl:
      created.spreadsheetUrl ||
      `https://docs.google.com/spreadsheets/d/${created.spreadsheetId}/edit`,
    title: created.properties?.title || title,
  };
}

export async function overwriteSheetValues(
  accessToken: string,
  spreadsheetId: string,
  sheetTitle: string,
  headers: string[],
  rows: string[][]
): Promise<{ updatedRows: number }> {
  const clearRange = `${escapeSheetTitle(sheetTitle)}!A1:ZZ50000`;
  await googleFetch(
    accessToken,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(clearRange)}:clear`,
    { method: 'POST', body: JSON.stringify({}) }
  );

  const values = [headers, ...rows];
  const writeRange = `${escapeSheetTitle(sheetTitle)}!A1`;
  const result = await googleFetch<{ updatedRows?: number }>(
    accessToken,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(writeRange)}?valueInputOption=USER_ENTERED`,
    {
      method: 'PUT',
      body: JSON.stringify({ values }),
    }
  );

  return { updatedRows: result.updatedRows ?? values.length };
}

export async function appendSheetRows(
  accessToken: string,
  spreadsheetId: string,
  sheetTitle: string,
  rows: string[][]
): Promise<{ updatedRows: number }> {
  const range = `${escapeSheetTitle(sheetTitle)}!A1`;
  const result = await googleFetch<{ updates?: { updatedRows?: number } }>(
    accessToken,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
    {
      method: 'POST',
      body: JSON.stringify({ values: rows }),
    }
  );

  return { updatedRows: result.updates?.updatedRows ?? rows.length };
}
