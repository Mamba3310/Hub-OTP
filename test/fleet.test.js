import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DASH_TABS, nodeStatus, nodeIp, fleetCounts, fleetHealth, fmtAgo, fleetRow, fleetRows,
  rowMatches, filterFleetRows, fleetSummary, rowsToCsv,
} from '../shared/fleet.js';

const node = (id, extra = {}) => ({
  id, name: id.toUpperCase(), os: 'win32 10.0', online: true, reconnecting: false,
  stats: { cpu: 20, mem: 40, fpsCam: 12, fpsScreen: 8 }, monitors: [{ index: 0 }], lastSeen: 1_000_000, ...extra,
});

test('nodeStatus classifies online, reconnecting and offline in order', () => {
  assert.equal(nodeStatus(node('a')), 'online');
  assert.equal(nodeStatus(node('b', { online: true, reconnecting: true })), 'online');
  assert.equal(nodeStatus(node('c', { online: false, reconnecting: true })), 'reconnecting');
  assert.equal(nodeStatus(node('d', { online: false, reconnecting: false })), 'offline');
  assert.equal(nodeStatus(null), 'offline');
});

test('nodeStatus reports held machines as stopped before online/offline checks', () => {
  const held = node('s', { online: false, reconnecting: false, held: true });
  assert.equal(nodeStatus(held), 'held');
  assert.equal(nodeStatus(node('t', { online: true, held: true })), 'held');
  const row = fleetRow(held, 1_000_000);
  assert.equal(row.held, true);
  assert.equal(row.status, 'held');
  assert.equal(fleetRow(node('u')).held, false);
  const rows = fleetRows([node('a'), held], []);
  assert.deepEqual(filterFleetRows(rows, { tab: 'held' }).map((r) => r.name), ['S']);
  assert.equal(fleetSummary([node('a'), held], []).counts.held, 1);
  assert.equal(fleetHealth([node('a'), held]), 50);
});

test('fleetCounts includes pending rows in all, fleetHealth ignores them', () => {
  const nodes = [node('a'), node('b', { online: false, reconnecting: true }), node('c', { online: false })];
  const pending = [{ id: 'p1', name: 'NEW' }, { id: 'p2', name: 'NEW2' }];
  assert.deepEqual(fleetCounts(nodes, pending), { all: 5, online: 1, reconnecting: 1, offline: 1, held: 0, pending: 2 });
  assert.equal(fleetHealth(nodes), 33);
  assert.equal(fleetHealth([]), 0);
  assert.equal(fleetHealth([node('a'), node('b')]), 100);
});

test('fmtAgo buckets seconds, minutes, hours, days and missing timestamps', () => {
  const now = 8_640_000_000;
  assert.equal(fmtAgo(null, now), 'never');
  assert.equal(fmtAgo(0, now), 'never');
  assert.equal(fmtAgo(now - 2000, now), 'just now');
  assert.equal(fmtAgo(now - 42_000, now), '42s ago');
  assert.equal(fmtAgo(now - 5 * 60_000, now), '5m ago');
  assert.equal(fmtAgo(now - 3 * 3600_000, now), '3h ago');
  assert.equal(fmtAgo(now - 2 * 86400_000, now), '2d ago');
});

test('fleetRow maps roster fields and falls back cleanly', () => {
  const row = fleetRow(node('a', { ips: ['10.0.0.5', '192.168.1.9'], appVersion: '0.7.3', tags: ['office'], note: 'desk 2', mac: 'AA:BB' }), 1_000_000);
  assert.equal(row.name, 'A');
  assert.equal(row.ip, '10.0.0.5');
  assert.equal(row.agentVersion, '0.7.3');
  assert.equal(row.status, 'online');
  assert.equal(row.cpu, 20);
  assert.equal(row.screens, 1);
  assert.equal(row.camFps, 12);
  assert.equal(row.ago, 'now');
  assert.equal(row.tags[0], 'office');
  const bare = fleetRow({ id: 'x', online: false, lastSeen: 1_000_000 - 120_000 }, 1_000_000);
  assert.equal(bare.ip, '', 'no ips array gives empty string');
  assert.equal(bare.os, 'unknown');
  assert.equal(bare.cpu, null);
  assert.equal(bare.ago, '2m ago');
  assert.equal(nodeIp({ ips: ['  ', '10.1.1.1'] }), '10.1.1.1');
});

test('fleetRows appends pending hosts as pending rows', () => {
  const rows = fleetRows([node('a')], [{ id: 'p', name: 'HP-LAPTOP', os: 'win32' }]);
  assert.equal(rows.length, 2);
  const p = rows[1];
  assert.equal(p.status, 'pending');
  assert.equal(p.pending, true);
  assert.equal(p.ago, 'waiting');
  assert.equal(p.agentVersion, '');
});

test('filterFleetRows by tab and search (name, ip, tag, os, case-insensitive)', () => {
  const rows = fleetRows([
    node('a', { name: 'OFFICE-PC', ips: ['192.168.1.20'], tags: ['reception'] }),
    node('b', { name: 'HP-LAPTOP', online: false }),
  ], [{ id: 'p', name: 'NEW-NODE' }]);
  assert.deepEqual(filterFleetRows(rows, { tab: 'all' }).map((r) => r.name), ['OFFICE-PC', 'HP-LAPTOP', 'NEW-NODE']);
  assert.deepEqual(filterFleetRows(rows, { tab: 'online' }).map((r) => r.name), ['OFFICE-PC']);
  assert.deepEqual(filterFleetRows(rows, { tab: 'offline' }).map((r) => r.name), ['HP-LAPTOP']);
  assert.deepEqual(filterFleetRows(rows, { tab: 'pending' }).map((r) => r.name), ['NEW-NODE']);
  assert.deepEqual(filterFleetRows(rows, { tab: 'all', query: '192.168' }).map((r) => r.name), ['OFFICE-PC']);
  assert.deepEqual(filterFleetRows(rows, { tab: 'all', query: 'RECEPTION' }).map((r) => r.name), ['OFFICE-PC']);
  assert.deepEqual(filterFleetRows(rows, { tab: 'all', query: 'hp-lap' }).map((r) => r.name), ['HP-LAPTOP']);
  assert.deepEqual(filterFleetRows(rows, { tab: 'bogus' }).length, 3, 'unknown tab falls back to all');
  assert.equal(DASH_TABS.includes('reconnecting'), true);
  assert.equal(rowMatches(rows[0], 'WIN32'), true);
});

test('fleetSummary averages online hosts and counts live streams', () => {
  const nodes = [
    node('a', { stats: { cpu: 10, mem: 30, fpsCam: 15, fpsScreen: 15 } }),
    node('b', { stats: { cpu: 30, mem: 70, fpsCam: 0, fpsScreen: 5 }, online: false }),
    node('c', { stats: { cpu: 50, mem: 90, fpsCam: 20, fpsScreen: 0 } }),
  ];
  const s = fleetSummary(nodes, [{ id: 'p', name: 'P' }]);
  assert.equal(s.counts.all, 4);
  assert.equal(s.health, 67);
  assert.equal(s.camLive, 2);
  assert.equal(s.screensLive, 1);
  assert.equal(s.totalFps, 50);
  assert.equal(s.avgCpu, 30);
  assert.equal(s.avgMem, 60);
  const empty = fleetSummary([], []);
  assert.equal(empty.avgCpu, null);
  assert.equal(empty.totalFps, 0);
});

test('rowsToCsv emits a header, quotes commas/quotes and ends with a newline', () => {
  const rows = fleetRows([
    node('a', { name: 'PC, "LAB"', ips: ['10.0.0.2'], os: 'win32', appVersion: '0.7.3', tags: ['a', 'b'] }),
  ], [{ id: 'p', name: 'NEW' }]);
  const csv = rowsToCsv(rows);
  assert.ok(csv.endsWith('\n'));
  const lines = csv.trimEnd().split('\n');
  assert.equal(lines.length, 3);
  assert.ok(lines[0].startsWith('Hostname / Alias,IP Address,Agent & OS,Status'));
  assert.ok(lines[1].includes('"PC, ""LAB"""'));
  assert.ok(lines[1].includes('10.0.0.2'));
  assert.ok(lines[1].includes('0.7.3'));
  assert.ok(lines[2].startsWith('NEW,,unknown,PENDING'));
});
