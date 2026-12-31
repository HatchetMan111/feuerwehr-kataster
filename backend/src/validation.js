// Zentrale Eingabe-Prüfung (Single Source of Truth für Backend & Tests).
// Reine Funktionen ohne DB/Express-Abhängigkeit, damit sie überall testbar sind.

export const LIMITS = {
  name: 200,
  accessibility: 300,
  condition_note: 2000,
  owner_name: 200,
  owner_phone: 60,
  key_deposit_note: 500,
  capacity_liters: 1_000_000_000,
  passwordMin: 8,
  passwordMax: 200,
  usernameMin: 3,
  usernameMax: 50,
  overdueMonthsMin: 1,
  overdueMonthsMax: 120,
};

export function parseId(raw) {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function optionalString(value, field, errors) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') {
    errors.push(`${field} muss ein Text sein.`);
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > LIMITS[field]) {
    errors.push(`${field} ist zu lang (max. ${LIMITS[field]} Zeichen).`);
    return null;
  }
  return trimmed;
}

export function isValidDateString(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return false;
  return date.toISOString().slice(0, 10) === value;
}

// Prüft und normalisiert einen Punkt aus POST/PUT.
// Rückgabe: { error: string } ODER { value: normalisierte Felder }.
export function validatePointBody(body) {
  const b = body && typeof body === 'object' ? body : {};
  const errors = [];

  if (typeof b.name !== 'string' || !b.name.trim()) {
    errors.push('Name ist erforderlich.');
  } else if (b.name.trim().length > LIMITS.name) {
    errors.push(`Name darf höchstens ${LIMITS.name} Zeichen lang sein.`);
  }

  const lat = Number(b.lat);
  const lng = Number(b.lng);
  if (b.lat === '' || b.lat == null || !Number.isFinite(lat) || lat < -90 || lat > 90) {
    errors.push('Breitengrad ist ungültig.');
  }
  if (b.lng === '' || b.lng == null || !Number.isFinite(lng) || lng < -180 || lng > 180) {
    errors.push('Längengrad ist ungültig.');
  }

  const categoryId = Number(b.category_id);
  if (b.category_id == null || b.category_id === '' || !Number.isInteger(categoryId) || categoryId <= 0) {
    errors.push('Bitte eine gültige Kategorie wählen.');
  }

  let capacity = null;
  if (b.capacity_liters != null && b.capacity_liters !== '') {
    const n = Number(b.capacity_liters);
    if (!Number.isInteger(n) || n < 0 || n > LIMITS.capacity_liters) {
      errors.push('Fassungsvermögen muss eine ganze Zahl zwischen 0 und 1.000.000.000 sein.');
    } else {
      capacity = n;
    }
  }

  let lastChecked = null;
  if (b.last_checked != null && b.last_checked !== '') {
    if (typeof b.last_checked !== 'string' || !isValidDateString(b.last_checked)) {
      errors.push('Datum der letzten Prüfung ist ungültig (Format JJJJ-MM-TT).');
    } else {
      lastChecked = b.last_checked;
    }
  }

  const fields = {};
  for (const field of ['accessibility', 'condition_note', 'owner_name', 'owner_phone', 'key_deposit_note']) {
    fields[field] = optionalString(b[field], field, errors);
  }

  if (errors.length) return { error: errors[0], errors };

  return {
    value: {
      name: b.name.trim(),
      category_id: categoryId,
      lat,
      lng,
      capacity_liters: capacity,
      accessibility: fields.accessibility,
      condition_note: fields.condition_note,
      owner_name: fields.owner_name,
      owner_phone: fields.owner_phone,
      key_deposit_note: fields.key_deposit_note,
      last_checked: lastChecked,
    },
  };
}

export function validateUsername(value) {
  if (typeof value !== 'string') return { error: 'Benutzername ist erforderlich.' };
  const username = value.trim();
  if (username.length < LIMITS.usernameMin || username.length > LIMITS.usernameMax) {
    return { error: `Benutzername muss ${LIMITS.usernameMin}–${LIMITS.usernameMax} Zeichen lang sein.` };
  }
  if (!/^[A-Za-z0-9._-]+$/.test(username)) {
    return { error: 'Benutzername darf nur Buchstaben, Ziffern, Punkt, Bindestrich und Unterstrich enthalten.' };
  }
  return { value: username };
}

export function validatePassword(value, { field = 'Passwort' } = {}) {
  if (typeof value !== 'string' || value.length < LIMITS.passwordMin) {
    return { error: `${field} muss mindestens ${LIMITS.passwordMin} Zeichen haben.` };
  }
  if (value.length > LIMITS.passwordMax) {
    return { error: `${field} ist zu lang (max. ${LIMITS.passwordMax} Zeichen).` };
  }
  if (value.trim().length === 0) {
    return { error: `${field} darf nicht nur aus Leerzeichen bestehen.` };
  }
  return { value };
}

export function validateSettings(body) {
  const b = body && typeof body === 'object' ? body : {};
  if (typeof b.wehrname !== 'string' || !b.wehrname.trim()) {
    return { error: 'Name der Feuerwehr darf nicht leer sein.' };
  }
  if (b.wehrname.trim().length > 120) {
    return { error: 'Name der Feuerwehr darf höchstens 120 Zeichen lang sein.' };
  }
  const months = Number(b.overdue_months);
  if (!Number.isInteger(months) || months < LIMITS.overdueMonthsMin || months > LIMITS.overdueMonthsMax) {
    return { error: `Prüfintervall muss zwischen ${LIMITS.overdueMonthsMin} und ${LIMITS.overdueMonthsMax} Monaten liegen.` };
  }
  return { value: { wehrname: b.wehrname.trim(), overdue_months: months } };
}

// Prüft die Datei-Signatur (Magic Bytes) gegen den angegebenen MIME-Typ,
// damit z.B. kein HTML/JS als image/jpeg hochgeladen werden kann.
export function isValidImageSignature(buffer, mime) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  if (mime === 'image/jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mime === 'image/png') {
    return buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (mime === 'image/webp') {
    return buffer.subarray(0, 4).toString('ascii') === 'RIFF'
      && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  return false;
}
