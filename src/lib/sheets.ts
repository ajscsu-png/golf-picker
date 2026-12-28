import { google } from 'googleapis';
import type { sheets_v4 } from 'googleapis';
import type { Tournament, Participant, Pick, GolferScore, Cut, TeamScoreSnapshot } from '@/types';

const SHEET_ID = process.env.GOOGLE_SHEETS_ID!;

let cachedClientKey: string | null = null;
let cachedSheetsClient: sheets_v4.Sheets | null = null;

function getAuth(email: string, keyBase64: string) {
  const keyJson = Buffer.from(keyBase64, 'base64').toString('utf-8');
  const key = JSON.parse(keyJson);

  return new google.auth.GoogleAuth({
    credentials: {
      client_email: email,
      private_key: key.private_key,
    },
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
}

export function getSheetsClient(): sheets_v4.Sheets {
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL!;
  const keyBase64 = process.env.GOOGLE_SERVICE_ACCOUNT_KEY!;
  const cacheKey = `${email}\u0000${keyBase64}`;

  if (!cachedSheetsClient || cachedClientKey !== cacheKey) {
    cachedSheetsClient = google.sheets({ version: 'v4', auth: getAuth(email, keyBase64) });
    cachedClientKey = cacheKey;
  }

  return cachedSheetsClient;
}

function sheets() {
  return getSheetsClient();
}

export interface SheetsReadClient {
  valuesGet: (sheetName: string) => Promise<string[][]>;
  valuesBatchGet: (sheetNames: readonly string[]) => Promise<Array<string[][] | undefined>>;
}

function defaultReadClient(): SheetsReadClient {
  const client = sheets();
  return {
    async valuesGet(sheetName: string) {
      const res = await client.spreadsheets.values.get({
        spreadsheetId: SHEET_ID,
        range: sheetName,
      });
      return (res.data.values ?? []) as string[][];
    },
    async valuesBatchGet(sheetNames: readonly string[]) {
      const res = await client.spreadsheets.values.batchGet({
        spreadsheetId: SHEET_ID,
        ranges: [...sheetNames],
      });
      return (res.data.valueRanges ?? []).map((vr) => vr.values as string[][] | undefined);
    },
  };
}

function isMissingRangeError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('Unable to parse range') || msg.includes('badRequest');
}

// ─── Generic helpers ────────────────────────────────────────────────────────

async function getRowsWithClient(
  sheetName: string,
  client: SheetsReadClient
): Promise<string[][]> {
  try {
    const rows = await client.valuesGet(sheetName);
    return rows.slice(1); // skip header row
  } catch (err: unknown) {
    // Sheet tab doesn't exist yet — return empty rather than crashing
    if (isMissingRangeError(err)) {
      return [];
    }
    throw err;
  }
}

async function getRows(sheetName: string): Promise<string[][]> {
  return getRowsWithClient(sheetName, defaultReadClient());
}

export async function readSheetsBatch(
  sheetNames: readonly string[],
  client: SheetsReadClient = defaultReadClient()
): Promise<Record<string, string[][]>> {
  const uniqueNames = Array.from(new Set(sheetNames));
  if (uniqueNames.length === 0) return {};

  try {
    const valueRanges = await client.valuesBatchGet(uniqueNames);
    const out: Record<string, string[][]> = {};
    for (let i = 0; i < uniqueNames.length; i++) {
      out[uniqueNames[i]] = (valueRanges[i] ?? []).slice(1);
    }
    return out;
  } catch (err: unknown) {
    // If any optional tab (e.g. Drops, Trash, TeamScoreHistory) doesn't exist yet,
    // Google Sheets batchGet rejects the batch. Fall back cleanly per tab so
    // missing tabs return [] just like getRows().
    if (!isMissingRangeError(err)) {
      throw err;
    }
    const entries = await Promise.all(
      uniqueNames.map(async (name) => [name, await getRowsWithClient(name, client)] as const)
    );
    return Object.fromEntries(entries);
  }
}

async function appendRow(sheetName: string, values: string[]): Promise<void> {
  await sheets().spreadsheets.values.append({
    spreadsheetId: SHEET_ID,
    range: sheetName,
    valueInputOption: 'RAW',
    requestBody: { values: [values] },
  });
}

async function clearAndWriteRows(
  sheetName: string,
  header: string[],
  rows: string[][]
): Promise<void> {
  const allRows = [header, ...rows];
  await sheets().spreadsheets.values.clear({
    spreadsheetId: SHEET_ID,
    range: sheetName,
  });
  if (allRows.length > 0) {
    await sheets().spreadsheets.values.update({
      spreadsheetId: SHEET_ID,
      range: `${sheetName}!A1`,
      valueInputOption: 'RAW',
      requestBody: { values: allRows },
    });
  }
}

async function ensureSheetWithHeader(sheetName: string, header: string[]): Promise<void> {
  try {
    const result = await sheets().spreadsheets.values.get({
      spreadsheetId: SHEET_ID,
      range: `${sheetName}!1:1`,
    });
    if ((result.data.values?.[0] ?? []).length === 0) {
      await sheets().spreadsheets.values.update({
        spreadsheetId: SHEET_ID,
        range: `${sheetName}!A1`,
        valueInputOption: 'RAW',
        requestBody: { values: [header] },
      });
    }
    return;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.includes('Unable to parse range') && !message.includes('badRequest')) throw err;
  }

  try {
    await sheets().spreadsheets.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: { requests: [{ addSheet: { properties: { title: sheetName } } }] },
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.toLowerCase().includes('already exists')) throw err;
  }

  await sheets().spreadsheets.values.update({
    spreadsheetId: SHEET_ID,
    range: `${sheetName}!A1`,
    valueInputOption: 'RAW',
    requestBody: { values: [header] },
  });
}

// ─── Config ─────────────────────────────────────────────────────────────────

export async function getConfig(key: string): Promise<string | null> {
  const rows = await getRows('Config');
  const row = rows.find((r) => r[0] === key);
  return row?.[1] ?? null;
}

export function getConfigValueRange(rows: string[][], key: string): string | null {
  const rowIndex = rows.findIndex((r) => r[0] === key);
  return rowIndex === -1 ? null : `Config!B${rowIndex + 2}`;
}

export async function setConfig(key: string, value: string): Promise<void> {
  const rows = await getRows('Config');
  const range = getConfigValueRange(rows, key);

  if (range) {
    await sheets().spreadsheets.values.update({
      spreadsheetId: SHEET_ID,
      range,
      valueInputOption: 'RAW',
      requestBody: { values: [[value]] },
    });
    return;
  }

  await appendRow('Config', [key, value]);
}

// ─── Tournaments ─────────────────────────────────────────────────────────────

const TOURNAMENT_HEADER = ['id', 'name', 'year', 'espn_event_id', 'status', 'picks_per_person', 'cuts_per_person', 'is_major', 'has_single_draft'];

export function getRowsWithSingleActiveTournament(rows: string[][], activeTournamentId: string): string[][] {
  return rows.map((r) => {
    if (r[0] === activeTournamentId) return [r[0], r[1], r[2], r[3], 'active', ...r.slice(5)];
    if (r[4] === 'active') return [r[0], r[1], r[2], r[3], 'completed', ...r.slice(5)];
    return r;
  });
}

function rowToTournament(r: string[]): Tournament {
  return {
    id: r[0],
    name: r[1],
    year: parseInt(r[2], 10),
    espnEventId: r[3],
    status: r[4] as Tournament['status'],
    picksPerPerson: parseInt(r[5], 10),
    cutsPerPerson: parseInt(r[6] ?? '0', 10) || 0,
    isMajor: r[7] === '1',
    hasSingleDraft: r[8] === '1',
  };
}

export async function getTournaments(): Promise<Tournament[]> {
  const rows = await getRows('Tournaments');
  return rows.filter((r) => r.length >= 6).map(rowToTournament);
}

export async function getTournamentById(id: string): Promise<Tournament | null> {
  const all = await getTournaments();
  return all.find((t) => t.id === id) ?? null;
}

export async function createTournament(
  t: Omit<Tournament, 'id'>
): Promise<Tournament> {
  const id = crypto.randomUUID();
  const row = [id, t.name, String(t.year), t.espnEventId, t.status, String(t.picksPerPerson), String(t.cutsPerPerson ?? 0), t.isMajor ? '1' : '0', t.hasSingleDraft ? '1' : '0'];
  await appendRow('Tournaments', row);
  return { id, ...t };
}

// Also update deleteTournament to include Cuts sheet
const DROPS_HEADER = ['tournament_id', 'participant_name', 'golfer_espn_id', 'golfer_name', 'drop_number'];

export async function getCuts(tournamentId: string): Promise<Cut[]> {
  const rows = await getRows('Drops');
  return rows
    .filter((r) => r[0] === tournamentId)
    .map((r) => ({
      tournamentId: r[0],
      participantName: r[1],
      golferEspnId: r[2],
      golferName: r[3],
      dropNumber: parseInt(r[4] ?? '1', 10) || 1,
    }));
}

export async function setCuts(tournamentId: string, participantName: string, cuts: Array<{ golferEspnId: string; golferName: string; dropNumber: number }>): Promise<void> {
  const allRows = await getRows('Drops');
  const otherRows = allRows.filter((r) => !(r[0] === tournamentId && r[1] === participantName));
  const newRows = cuts.map((c) => [tournamentId, participantName, c.golferEspnId, c.golferName, String(c.dropNumber)]);
  await clearAndWriteRows('Drops', DROPS_HEADER, [...otherRows, ...newRows]);
}

export async function updateTournamentStatus(
  id: string,
  status: Tournament['status']
): Promise<void> {
  const rows = await getRows('Tournaments');
  const updated = rows.map((r) => (r[0] === id ? [r[0], r[1], r[2], r[3], status, ...r.slice(5)] : r));
  await clearAndWriteRows('Tournaments', TOURNAMENT_HEADER, updated);
}

export async function setActiveTournament(id: string): Promise<Tournament | null> {
  const rows = await getRows('Tournaments');
  const target = rows.find((r) => r[0] === id);
  if (!target) return null;

  const updated = getRowsWithSingleActiveTournament(rows, id);
  await Promise.all([
    clearAndWriteRows('Tournaments', TOURNAMENT_HEADER, updated),
    setConfig('active_tournament_id', id),
  ]);

  const updatedTarget = updated.find((r) => r[0] === id) ?? target;
  return rowToTournament(updatedTarget);
}

export async function updateTournament(
  id: string,
  fields: Partial<Omit<Tournament, 'id'>>
): Promise<void> {
  const rows = await getRows('Tournaments');
  const updated = rows.map((r) => {
    if (r[0] !== id) return r;
    return [
      r[0],
      fields.name ?? r[1],
      fields.year !== undefined ? String(fields.year) : r[2],
      fields.espnEventId ?? r[3],
      fields.status ?? r[4],
      fields.picksPerPerson !== undefined ? String(fields.picksPerPerson) : r[5],
      fields.cutsPerPerson !== undefined ? String(fields.cutsPerPerson) : r[6],
      fields.isMajor !== undefined ? (fields.isMajor ? '1' : '0') : r[7],
      fields.hasSingleDraft !== undefined ? (fields.hasSingleDraft ? '1' : '0') : r[8],
    ];
  });
  await clearAndWriteRows('Tournaments', TOURNAMENT_HEADER, updated);
}

export async function deleteTournament(id: string): Promise<void> {
  const [tRows, pRows, pickRows, scoreRows, cutRows] = await Promise.all([
    getRows('Tournaments'),
    getRows('Participants'),
    getRows('Picks'),
    getRows('Scores'),
    getRows('Drops'),
  ]);
  await Promise.all([
    clearAndWriteRows('Tournaments', TOURNAMENT_HEADER, tRows.filter((r) => r[0] !== id)),
    clearAndWriteRows('Participants', PARTICIPANT_HEADER, pRows.filter((r) => r[0] !== id)),
    clearAndWriteRows('Picks', PICKS_HEADER, pickRows.filter((r) => r[1] !== id)),
    clearAndWriteRows('Scores', SCORES_HEADER, scoreRows.filter((r) => r[0] !== id)),
    clearAndWriteRows('Drops', DROPS_HEADER, cutRows.filter((r) => r[0] !== id)),
  ]);
}

// ─── Participants ─────────────────────────────────────────────────────────────

const PARTICIPANT_HEADER = ['tournament_id', 'name', 'draft_position'];

function rowToParticipant(r: string[]): Participant {
  return {
    tournamentId: r[0],
    name: r[1],
    draftPosition: parseInt(r[2], 10),
  };
}

export async function getParticipants(tournamentId: string): Promise<Participant[]> {
  const rows = await getRows('Participants');
  return rows
    .filter((r) => r[0] === tournamentId)
    .map(rowToParticipant)
    .sort((a, b) => a.draftPosition - b.draftPosition);
}

export async function setParticipants(
  tournamentId: string,
  participants: Array<{ name: string; draftPosition: number }>
): Promise<void> {
  const allRows = await getRows('Participants');
  const otherRows = allRows.filter((r) => r[0] !== tournamentId);
  const newRows = getParticipantRows(tournamentId, participants);
  await clearAndWriteRows('Participants', PARTICIPANT_HEADER, [...otherRows, ...newRows]);
}

export function getParticipantRows(
  tournamentId: string,
  participants: Array<{ name: string; draftPosition: number }>
): string[][] {
  return participants.map((p) => [
    tournamentId,
    p.name,
    String(p.draftPosition),
  ]);
}

// ─── Picks ───────────────────────────────────────────────────────────────────

const PICKS_HEADER = [
  'id',
  'tournament_id',
  'overall_pick_number',
  'round_number',
  'pick_in_round',
  'participant_name',
  'golfer_name',
  'golfer_espn_id',
];

function rowToPick(r: string[]): Pick {
  return {
    id: r[0],
    tournamentId: r[1],
    overallPickNumber: parseInt(r[2], 10),
    roundNumber: parseInt(r[3], 10),
    pickInRound: parseInt(r[4], 10),
    participantName: r[5],
    golferName: r[6],
    golferEspnId: r[7],
  };
}

export async function getPicks(tournamentId: string): Promise<Pick[]> {
  const rows = await getRows('Picks');
  return rows
    .filter((r) => r[1] === tournamentId)
    .map(rowToPick)
    .sort((a, b) => a.overallPickNumber - b.overallPickNumber);
}

export async function appendPick(pick: Omit<Pick, 'id'>): Promise<Pick> {
  const id = crypto.randomUUID();
  const row = [
    id,
    pick.tournamentId,
    String(pick.overallPickNumber),
    String(pick.roundNumber),
    String(pick.pickInRound),
    pick.participantName,
    pick.golferName,
    pick.golferEspnId,
  ];
  await appendRow('Picks', row);
  return { id, ...pick };
}

export async function swapPick(
  tournamentId: string,
  participantName: string,
  oldGolferEspnId: string,
  newGolferEspnId: string,
  newGolferName: string
): Promise<void> {
  const allRows = await getRows('Picks');
  const updated = allRows.map((r) => {
    if (r[1] === tournamentId && r[5] === participantName && r[7] === oldGolferEspnId) {
      return [r[0], r[1], r[2], r[3], r[4], r[5], newGolferName, newGolferEspnId];
    }
    return r;
  });
  await clearAndWriteRows('Picks', PICKS_HEADER, updated);
}

export async function isGolferPicked(
  tournamentId: string,
  golferEspnId: string,
  currentRoundNumber: number
): Promise<boolean> {
  const rows = await getRows('Picks');
  const inSingleDraft = currentRoundNumber === 0;
  return rows.some((r) => {
    if (r[1] !== tournamentId || r[7] !== golferEspnId) return false;
    const round = parseInt(r[3], 10);
    // Only block re-picks within the same phase
    return inSingleDraft ? round === 0 : round !== 0;
  });
}

// ─── Scores ──────────────────────────────────────────────────────────────────

const SCORES_HEADER = [
  'tournament_id',
  'golfer_espn_id',
  'golfer_name',
  'position',
  'total_score',
  'r1',
  'r2',
  'r3',
  'r4',
  'status',
  'thru',
  'tee_time',
];

function rowToScore(r: string[]): GolferScore {
  return {
    tournamentId: r[0],
    golferEspnId: r[1],
    golferName: r[2],
    position: r[3] ?? '',
    totalScore: r[4] !== '' && r[4] !== undefined ? parseInt(r[4], 10) : null,
    r1: r[5] !== '' && r[5] !== undefined ? parseInt(r[5], 10) : null,
    r2: r[6] !== '' && r[6] !== undefined ? parseInt(r[6], 10) : null,
    r3: r[7] !== '' && r[7] !== undefined ? parseInt(r[7], 10) : null,
    r4: r[8] !== '' && r[8] !== undefined ? parseInt(r[8], 10) : null,
    status: (r[9] ?? 'active') as GolferScore['status'],
    thru: r[10] !== '' && r[10] !== undefined ? parseInt(r[10], 10) : null,
    teeTime: r[11] !== '' && r[11] !== undefined ? r[11] : null,
  };
}

function scoreToRow(s: GolferScore): string[] {
  return [
    s.tournamentId,
    s.golferEspnId,
    s.golferName,
    s.position,
    s.totalScore !== null ? String(s.totalScore) : '',
    s.r1 !== null ? String(s.r1) : '',
    s.r2 !== null ? String(s.r2) : '',
    s.r3 !== null ? String(s.r3) : '',
    s.r4 !== null ? String(s.r4) : '',
    s.status,
    s.thru !== null ? String(s.thru) : '',
    s.teeTime ?? '',
  ];
}

export async function getScores(tournamentId: string): Promise<GolferScore[]> {
  const rows = await getRows('Scores');
  return rows.filter((r) => r[0] === tournamentId).map(rowToScore);
}

export async function upsertScores(incoming: GolferScore[]): Promise<void> {
  if (incoming.length === 0) return;
  const tournamentId = incoming[0].tournamentId;
  const allRows = await getRows('Scores');
  const otherRows = allRows.filter((r) => r[0] !== tournamentId);
  const newRows = incoming.map(scoreToRow);
  await clearAndWriteRows('Scores', SCORES_HEADER, [...otherRows, ...newRows]);
  await setConfig('last_scores_updated', new Date().toISOString());
}

// ─── Team score history ─────────────────────────────────────────────────────

const TEAM_SCORE_HISTORY_HEADER = [
  'tournament_id',
  'participant_name',
  'local_date',
  'hour_key',
  'captured_at',
  'team_total',
  'snapshot_type',
];

function teamScoreSnapshotToRow(snapshot: TeamScoreSnapshot): string[] {
  return [
    snapshot.tournamentId,
    snapshot.participantName,
    snapshot.localDate,
    snapshot.hourKey,
    snapshot.capturedAt,
    String(snapshot.teamTotal),
    snapshot.snapshotType,
  ];
}

function rowToTeamScoreSnapshot(row: string[]): TeamScoreSnapshot {
  return {
    tournamentId: row[0],
    participantName: row[1],
    localDate: row[2],
    hourKey: row[3],
    capturedAt: row[4],
    teamTotal: Number(row[5]),
    snapshotType: row[6] as TeamScoreSnapshot['snapshotType'],
  };
}

export function getRowsWithTeamScoreSnapshots(
  rows: string[][],
  snapshots: TeamScoreSnapshot[]
): string[][] {
  const key = (row: string[]) => [row[0], row[1], row[2], row[3]].join('\u0000');
  const merged = new Map(rows.map((row) => [key(row), row]));
  for (const snapshot of snapshots) {
    const row = teamScoreSnapshotToRow(snapshot);
    merged.set(key(row), row);
  }
  return Array.from(merged.values());
}

export async function getTeamScoreHistory(tournamentId: string): Promise<TeamScoreSnapshot[]> {
  const rows = await getRows('TeamScoreHistory');
  return rows
    .filter((row) => row[0] === tournamentId && row.length >= TEAM_SCORE_HISTORY_HEADER.length)
    .map(rowToTeamScoreSnapshot);
}

export async function upsertTeamScoreSnapshots(snapshots: TeamScoreSnapshot[]): Promise<void> {
  if (snapshots.length === 0) return;
  await ensureSheetWithHeader('TeamScoreHistory', TEAM_SCORE_HISTORY_HEADER);
  const rows = await getRows('TeamScoreHistory');
  await clearAndWriteRows(
    'TeamScoreHistory',
    TEAM_SCORE_HISTORY_HEADER,
    getRowsWithTeamScoreSnapshots(rows, snapshots)
  );
}

// ─── Trash Talk ──────────────────────────────────────────────────────────────

const TRASH_HEADER = ['id', 'tournament_id', 'participant_name', 'message', 'created_at'];

export interface TrashMessage {
  id: string;
  tournamentId: string;
  participantName: string;
  message: string;
  createdAt: string;
}

export async function getTrashMessages(tournamentId: string): Promise<TrashMessage[]> {
  const rows = await getRows('Trash');
  return rows
    .filter((r) => r[1] === tournamentId)
    .map((r) => ({
      id: r[0],
      tournamentId: r[1],
      participantName: r[2],
      message: r[3],
      createdAt: r[4],
    }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function addTrashMessage(
  tournamentId: string,
  participantName: string,
  message: string
): Promise<TrashMessage> {
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  await appendRow('Trash', [id, tournamentId, participantName, message, createdAt]);
  return { id, tournamentId, participantName, message, createdAt };
}

// ─── Batched page/cron loaders ───────────────────────────────────────────────

function parseConfigValue(rows: string[][], key: string): string | null {
  const row = rows.find((r) => r[0] === key);
  return row?.[1] ?? null;
}

function parseTournaments(rows: string[][]): Tournament[] {
  return rows.filter((r) => r.length >= 6).map(rowToTournament);
}

function parseParticipants(rows: string[][], tournamentId: string): Participant[] {
  return rows
    .filter((r) => r[0] === tournamentId)
    .map(rowToParticipant)
    .sort((a, b) => a.draftPosition - b.draftPosition);
}

function parsePicks(rows: string[][], tournamentId: string): Pick[] {
  return rows
    .filter((r) => r[1] === tournamentId)
    .map(rowToPick)
    .sort((a, b) => a.overallPickNumber - b.overallPickNumber);
}

function parseScores(rows: string[][], tournamentId: string): GolferScore[] {
  return rows.filter((r) => r[0] === tournamentId).map(rowToScore);
}

function parseCuts(rows: string[][], tournamentId: string): Cut[] {
  return rows
    .filter((r) => r[0] === tournamentId)
    .map((r) => ({
      tournamentId: r[0],
      participantName: r[1],
      golferEspnId: r[2],
      golferName: r[3],
      dropNumber: parseInt(r[4] ?? '1', 10) || 1,
    }));
}

function parseTrashMessages(rows: string[][], tournamentId: string): TrashMessage[] {
  return rows
    .filter((r) => r[1] === tournamentId)
    .map((r) => ({
      id: r[0],
      tournamentId: r[1],
      participantName: r[2],
      message: r[3],
      createdAt: r[4],
    }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function parseTeamScoreHistory(rows: string[][], tournamentId: string): TeamScoreSnapshot[] {
  return rows
    .filter((row) => row[0] === tournamentId && row.length >= TEAM_SCORE_HISTORY_HEADER.length)
    .map(rowToTeamScoreSnapshot);
}

export async function getHomePageData(client?: SheetsReadClient) {
  const batch = await readSheetsBatch(['Config', 'Tournaments', 'Picks', 'Participants'], client);
  const activeTournamentId = parseConfigValue(batch.Config ?? [], 'active_tournament_id');
  const allTournaments = parseTournaments(batch.Tournaments ?? []);
  const activeTournament = activeTournamentId
    ? allTournaments.find((t) => t.id === activeTournamentId) ?? null
    : null;

  return {
    activeTournamentId,
    allTournaments,
    activeTournament,
    picks: activeTournament ? parsePicks(batch.Picks ?? [], activeTournament.id) : [],
    participants: activeTournament
      ? parseParticipants(batch.Participants ?? [], activeTournament.id)
      : [],
  };
}

export async function getLeaderboardPageData(tournamentId: string, client?: SheetsReadClient) {
  const batch = await readSheetsBatch(
    ['Tournaments', 'Participants', 'Picks', 'Scores', 'Drops', 'Trash', 'Config', 'TeamScoreHistory'],
    client
  );
  const tournament = parseTournaments(batch.Tournaments ?? []).find((t) => t.id === tournamentId) ?? null;
  return {
    tournament,
    participants: parseParticipants(batch.Participants ?? [], tournamentId),
    picks: parsePicks(batch.Picks ?? [], tournamentId),
    scores: parseScores(batch.Scores ?? [], tournamentId),
    cuts: parseCuts(batch.Drops ?? [], tournamentId),
    trashMessages: parseTrashMessages(batch.Trash ?? [], tournamentId),
    lastUpdatedRaw: parseConfigValue(batch.Config ?? [], 'last_scores_updated'),
    scoreHistory: parseTeamScoreHistory(batch.TeamScoreHistory ?? [], tournamentId),
  };
}

export async function getDraftPageData(tournamentId: string, client?: SheetsReadClient) {
  const batch = await readSheetsBatch(['Tournaments', 'Participants', 'Picks'], client);
  return {
    tournament: parseTournaments(batch.Tournaments ?? []).find((t) => t.id === tournamentId) ?? null,
    participants: parseParticipants(batch.Participants ?? [], tournamentId),
    picks: parsePicks(batch.Picks ?? [], tournamentId),
  };
}

export async function getCutPageData(tournamentId: string, client?: SheetsReadClient) {
  const batch = await readSheetsBatch(['Tournaments', 'Participants', 'Picks', 'Drops'], client);
  return {
    tournament: parseTournaments(batch.Tournaments ?? []).find((t) => t.id === tournamentId) ?? null,
    participants: parseParticipants(batch.Participants ?? [], tournamentId),
    picks: parsePicks(batch.Picks ?? [], tournamentId),
    cuts: parseCuts(batch.Drops ?? [], tournamentId),
  };
}

export async function getMomentumInputs(tournamentId: string, client?: SheetsReadClient) {
  const batch = await readSheetsBatch(['Participants', 'Picks', 'Drops', 'TeamScoreHistory'], client);
  return {
    participants: parseParticipants(batch.Participants ?? [], tournamentId),
    picks: parsePicks(batch.Picks ?? [], tournamentId),
    cuts: parseCuts(batch.Drops ?? [], tournamentId),
    existing: parseTeamScoreHistory(batch.TeamScoreHistory ?? [], tournamentId),
  };
}
