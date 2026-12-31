import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseId,
  validatePointBody,
  validateUsername,
  validatePassword,
  validateSettings,
  isValidDateString,
  isValidImageSignature,
} from '../src/validation.js';

const basePoint = {
  name: 'Löschteich Amtshof',
  category_id: 1,
  lat: 48.12345,
  lng: 9.12345,
  capacity_liters: 80000,
  accessibility: 'LKW-tauglich',
  condition_note: 'verlandet',
  owner_name: 'Gemeinde',
  owner_phone: '0731 1234',
  key_deposit_note: 'Schlüsselrohr',
  last_checked: '2026-01-15',
};

test('parseId akzeptiert nur positive ganze Zahlen', () => {
  assert.equal(parseId('42'), 42);
  assert.equal(parseId(7), 7);
  assert.equal(parseId('0'), null);
  assert.equal(parseId('-1'), null);
  assert.equal(parseId('abc'), null);
  assert.equal(parseId('1.5'), null);
  assert.equal(parseId(''), null);
});

test('validatePointBody normalisiert einen gültigen Punkt', () => {
  const result = validatePointBody({ ...basePoint, name: '  Teich  ' });
  assert.ok(result.value);
  assert.equal(result.value.name, 'Teich');
  assert.equal(result.value.capacity_liters, 80000);
  assert.equal(result.value.lat, 48.12345);
});

test('validatePointBody leert optionale Felder korrekt', () => {
  const result = validatePointBody({
    name: 'X', category_id: 1, lat: 50, lng: 10,
    capacity_liters: '', accessibility: '   ', last_checked: '',
  });
  assert.ok(result.value);
  assert.equal(result.value.capacity_liters, null);
  assert.equal(result.value.accessibility, null);
  assert.equal(result.value.last_checked, null);
});

test('validatePointBody lehnt 0/0 nicht ab, aber ungültige Koordinaten schon', () => {
  assert.ok(validatePointBody({ name: 'X', category_id: 1, lat: 0, lng: 0 }).value);
  assert.match(validatePointBody({ name: 'X', category_id: 1, lat: '', lng: 10 }).error, /Breitengrad/);
  assert.match(validatePointBody({ name: 'X', category_id: 1, lat: 91, lng: 10 }).error, /Breitengrad/);
  assert.match(validatePointBody({ name: 'X', category_id: 1, lat: 10, lng: 181 }).error, /Längengrad/);
  assert.match(validatePointBody({ name: 'X', category_id: 1, lat: 10, lng: NaN }).error, /Längengrad/);
});

test('validatePointBody prüft Name, Kategorie, Kapazität, Datum und Längen', () => {
  assert.match(validatePointBody({ ...basePoint, name: '   ' }).error, /Name/);
  assert.match(validatePointBody({ ...basePoint, name: 'a'.repeat(201) }).error, /Name/);
  assert.match(validatePointBody({ ...basePoint, category_id: null }).error, /Kategorie/);
  assert.match(validatePointBody({ ...basePoint, category_id: '1.5' }).error, /Kategorie/);
  assert.match(validatePointBody({ ...basePoint, capacity_liters: -1 }).error, /Fassungsvermögen/);
  assert.match(validatePointBody({ ...basePoint, capacity_liters: 1.5 }).error, /Fassungsvermögen/);
  assert.match(validatePointBody({ ...basePoint, capacity_liters: 'viel' }).error, /Fassungsvermögen/);
  assert.match(validatePointBody({ ...basePoint, last_checked: '2026-13-40' }).error, /Datum/);
  assert.match(validatePointBody({ ...basePoint, last_checked: '15.01.2026' }).error, /Datum/);
  assert.match(validatePointBody({ ...basePoint, accessibility: 'a'.repeat(301) }).error, /zu lang/);
  assert.match(validatePointBody({ ...basePoint, owner_name: { x: 1 } }).error, /Text/);
});

test('validatePointBody toleriert komplett leeren Body mit klarer Meldung', () => {
  const result = validatePointBody(null);
  assert.ok(result.error);
  assert.ok(result.errors.length >= 3);
});

test('isValidDateString prüft echte Kalenderdaten', () => {
  assert.equal(isValidDateString('2024-02-29'), true);
  assert.equal(isValidDateString('2025-02-29'), false);
  assert.equal(isValidDateString('2026-01-15'), true);
  assert.equal(isValidDateString('2026-1-5'), false);
});

test('validateUsername prüft Länge und Zeichensatz', () => {
  assert.ok(validateUsername('max.muster').value);
  assert.match(validateUsername('ab').error, /Benutzername/);
  assert.match(validateUsername('a b').error, /Benutzername/);
  assert.match(validateUsername('a'.repeat(51)).error, /Benutzername/);
  assert.match(validateUsername(null).error, /Benutzername/);
});

test('validatePassword prüft Mindest-/Maximallänge', () => {
  assert.ok(validatePassword('12345678').value);
  assert.match(validatePassword('1234567').error, /mindestens 8/);
  assert.match(validatePassword('        ').error, /Leerzeichen/);
  assert.match(validatePassword('x'.repeat(201)).error, /zu lang/);
});

test('validateSettings prüft Wehrname und Prüfintervall', () => {
  assert.ok(validateSettings({ wehrname: ' Musterwehr ', overdue_months: 12 }).value);
  assert.match(validateSettings({ wehrname: '', overdue_months: 12 }).error, /Name/);
  assert.match(validateSettings({ wehrname: 'X', overdue_months: 0 }).error, /Prüfintervall/);
  assert.match(validateSettings({ wehrname: 'X', overdue_months: 121 }).error, /Prüfintervall/);
  assert.match(validateSettings({ wehrname: 'X', overdue_months: '12.5' }).error, /Prüfintervall/);
});

test('isValidImageSignature erkennt echte Bild-Header', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(4)]);
  const html = Buffer.from('<html>not an image</html>');
  assert.equal(isValidImageSignature(jpeg, 'image/jpeg'), true);
  assert.equal(isValidImageSignature(png, 'image/png'), true);
  assert.equal(isValidImageSignature(webp, 'image/webp'), true);
  assert.equal(isValidImageSignature(html, 'image/jpeg'), false);
  assert.equal(isValidImageSignature(png, 'image/jpeg'), false);
  assert.equal(isValidImageSignature(Buffer.alloc(4), 'image/png'), false);
});
