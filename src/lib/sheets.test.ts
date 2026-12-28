import assert from 'node:assert/strict';
import test from 'node:test';

import {
  getConfigValueRange,
  getHomePageData,
  getLeaderboardPageData,
  getParticipantRows,
  getRowsWithSingleActiveTournament,
  getRowsWithTeamScoreSnapshots,
  getSheetsClient,
  readSheetsBatch,
} from './sheets.ts';
import type { SheetsReadClient } from './sheets.ts';
import type { TeamScoreSnapshot } from '../types/index.ts';

function teamSnapshot(overrides: Partial<TeamScoreSnapshot> = {}): TeamScoreSnapshot {
  return {
    tournamentId: 'open',
    participantName: 'Wyatt',
    localDate: '2026-07-19',
    hourKey: '2026-07-19T09:00',
    capturedAt: '2026-07-19T14:00:00.000Z',
    teamTotal: -10,
    snapshotType: 'hourly',
    ...overrides,
  };
}

test('config updates target only the matching value cell', () => {
  const rows = [
    ['active_tournament_id', 'old-id'],
    ['last_scores_updated', 'old-time'],
  ];

  assert.equal(getConfigValueRange(rows, 'active_tournament_id'), 'Config!B2');
  assert.equal(getConfigValueRange(rows, 'last_scores_updated'), 'Config!B3');
  assert.equal(getConfigValueRange(rows, 'missing'), null);
});

test('activating one tournament demotes any other active tournament', () => {
  const rows = [
    ['pga', 'PGA Championship', '2026', '401580346', 'active', '6', '2', '1', '1'],
    ['us-open', 'U.S. Open', '2026', '401580347', 'completed', '6', '2', '1', '1'],
    ['open', 'The Open Championship', '2026', '401580348', 'draft', '6', '2', '1', '1'],
  ];

  assert.deepEqual(
    getRowsWithSingleActiveTournament(rows, 'us-open').map((row) => [row[0], row[4]]),
    [
      ['pga', 'completed'],
      ['us-open', 'active'],
      ['open', 'draft'],
    ]
  );
});

test('participant rows do not persist phone numbers', () => {
  assert.deepEqual(
    getParticipantRows('us-open', [
      { name: 'Andy', draftPosition: 1 },
      { name: 'Connor', draftPosition: 2 },
    ]),
    [
      ['us-open', 'Andy', '1'],
      ['us-open', 'Connor', '2'],
    ]
  );
});

test('replaces a matching participant hour without duplicating it', () => {
  const existing = [[
    'open', 'Wyatt', '2026-07-19', '2026-07-19T09:00',
    '2026-07-19T14:00:00.000Z', '-10', 'hourly',
  ]];
  const rows = getRowsWithTeamScoreSnapshots(existing, [teamSnapshot({
    capturedAt: '2026-07-19T14:45:00.000Z',
    teamTotal: -12,
  })]);

  assert.equal(rows.length, 1);
  assert.equal(rows[0][4], '2026-07-19T14:45:00.000Z');
  assert.equal(rows[0][5], '-12');
});

test('keeps distinct participant and hour snapshots', () => {
  const rows = getRowsWithTeamScoreSnapshots([], [
    teamSnapshot(),
    teamSnapshot({ participantName: 'Andy' }),
    teamSnapshot({ hourKey: '2026-07-19T10:00' }),
  ]);
  assert.equal(rows.length, 3);
});

test('getSheetsClient caches instance for unchanged credentials and refreshes on change', () => {
  const prevEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const prevKey = process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
  try {
    process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = 'svc@example.iam.gserviceaccount.com';
    process.env.GOOGLE_SERVICE_ACCOUNT_KEY = Buffer.from(
      JSON.stringify({ private_key: 'test-key-1' })
    ).toString('base64');

    const first = getSheetsClient();
    const second = getSheetsClient();
    assert.equal(first, second);

    process.env.GOOGLE_SERVICE_ACCOUNT_KEY = Buffer.from(
      JSON.stringify({ private_key: 'test-key-2' })
    ).toString('base64');
    const third = getSheetsClient();
    assert.notEqual(first, third);
  } finally {
    if (prevEmail === undefined) delete process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
    else process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = prevEmail;
    if (prevKey === undefined) delete process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
    else process.env.GOOGLE_SERVICE_ACCOUNT_KEY = prevKey;
  }
});

test('getHomePageData fetches all required tabs in one batchGet call', async () => {
  let batchCalls = 0;
  let singleCalls = 0;
  const sheetsData: Record<string, string[][]> = {
    Config: [
      ['key', 'value'],
      ['active_tournament_id', 'masters-26'],
    ],
    Tournaments: [
      ['id', 'name', 'year', 'espn_event_id', 'status', 'picks_per_person', 'cuts_per_person', 'is_major', 'has_single_draft'],
      ['masters-26', 'Masters', '2026', '401580345', 'draft', '6', '1', '1', '0'],
      ['pga-25', 'PGA', '2025', '401580340', 'completed', '6', '1', '1', '0'],
    ],
    Picks: [
      ['id', 'tournament_id', 'overall', 'round', 'in_round', 'participant', 'golfer', 'espn_id'],
      ['p2', 'masters-26', '2', '1', '2', 'Andrew', 'Rory', '3470'],
      ['p1', 'masters-26', '1', '1', '1', 'Andy', 'Scottie', '9478'],
      ['p0', 'pga-25', '1', '1', '1', 'Andy', 'Xander', '10140'],
    ],
    Participants: [
      ['tournament_id', 'name', 'draft_position'],
      ['masters-26', 'Andrew', '2'],
      ['masters-26', 'Andy', '1'],
    ],
  };

  const client: SheetsReadClient = {
    async valuesGet(name) {
      singleCalls++;
      return sheetsData[name] ?? [];
    },
    async valuesBatchGet(names) {
      batchCalls++;
      return names.map((name) => sheetsData[name]);
    },
  };

  const data = await getHomePageData(client);
  assert.equal(batchCalls, 1);
  assert.equal(singleCalls, 0);
  assert.equal(data.activeTournament?.id, 'masters-26');
  assert.equal(data.allTournaments.length, 2);
  assert.deepEqual(
    data.participants.map((p) => p.name),
    ['Andy', 'Andrew']
  );
  assert.deepEqual(
    data.picks.map((p) => p.overallPickNumber),
    [1, 2]
  );
});

test('readSheetsBatch falls back gracefully when an optional tab is missing', async () => {
  let batchCalls = 0;
  let singleCalls = 0;
  const existing: Record<string, string[][]> = {
    Tournaments: [
      ['id', 'name', 'year', 'espn_event_id', 'status', 'picks_per_person', 'cuts_per_person', 'is_major', 'has_single_draft'],
      ['open-26', 'The Open', '2026', '401580348', 'active', '6', '2', '1', '1'],
    ],
    Participants: [
      ['tournament_id', 'name', 'draft_position'],
      ['open-26', 'Wyatt', '1'],
    ],
    Picks: [['id', 'tournament_id', 'overall', 'round', 'in_round', 'participant', 'golfer', 'espn_id']],
    Scores: [['tournament_id', 'golfer_espn_id', 'golfer_name', 'position', 'total_score', 'r1', 'r2', 'r3', 'r4', 'status', 'thru', 'tee_time']],
    Drops: [['tournament_id', 'participant_name', 'golfer_espn_id', 'golfer_name', 'drop_number']],
    Trash: [['id', 'tournament_id', 'participant_name', 'message', 'created_at']],
    Config: [['key', 'value'], ['last_scores_updated', '2026-07-19T14:00:00.000Z']],
  };

  const client: SheetsReadClient = {
    async valuesGet(name) {
      singleCalls++;
      if (!(name in existing)) {
        throw new Error(`Unable to parse range: ${name}`);
      }
      return existing[name];
    },
    async valuesBatchGet(names) {
      batchCalls++;
      if (names.includes('TeamScoreHistory')) {
        throw new Error('Unable to parse range: TeamScoreHistory');
      }
      return names.map((name) => existing[name]);
    },
  };

  const result = await getLeaderboardPageData('open-26', client);
  assert.equal(batchCalls, 1);
  assert.equal(singleCalls, 8);
  assert.equal(result.tournament?.name, 'The Open');
  assert.equal(result.lastUpdatedRaw, '2026-07-19T14:00:00.000Z');
  assert.deepEqual(result.scoreHistory, []);
});

test('readSheetsBatch deduplicates requested tab names', async () => {
  let receivedRanges: readonly string[] = [];
  const client: SheetsReadClient = {
    async valuesGet() {
      return [];
    },
    async valuesBatchGet(names) {
      receivedRanges = names;
      return names.map(() => [['header'], ['val']]);
    },
  };

  const out = await readSheetsBatch(['Config', 'Tournaments', 'Config'], client);
  assert.deepEqual(receivedRanges, ['Config', 'Tournaments']);
  assert.deepEqual(out.Config, [['val']]);
});
