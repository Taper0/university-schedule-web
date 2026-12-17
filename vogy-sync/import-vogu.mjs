import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const base = 'https://tt2.vogu35.ru/';
const groupId = process.argv[2] ?? '210';
if (!/^\d+$/.test(groupId)) throw new Error('Нужен числовой id группы');
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(new Date());
const shift = count => new Date(Date.parse(`${today}T12:00:00Z`) + count * 86400000).toISOString().slice(0, 10);
const from = process.argv[3] ?? shift(-31);
const to = process.argv[4] ?? shift(31);
if (![from, to].every(value => /^\d{4}-\d{2}-\d{2}$/.test(value)) || from > to) {
  throw new Error('Даты: YYYY-MM-DD, начало не позже конца');
}
const directory = fileURLToPath(new URL('../public/data/', import.meta.url));
const page = await fetch(base, { signal: AbortSignal.timeout(30000) });
if (!page.ok) throw new Error(`Страница источника: HTTP ${page.status}`);
const html = await page.text();
const decode = value => value.replaceAll('&quot;', '"').replaceAll('&#x27;', "'")
  .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
const embedded = id => {
  const match = html.match(new RegExp(`id="${id}" data-json="([^"]*)"`));
  if (!match) throw new Error(`Изменилась страница источника: нет ${id}`);
  return JSON.parse(decode(match[1]));
};
const groups = embedded('jsonGroups');
const group = groups.find(item => String(item.id) === groupId);
if (!group) throw new Error(`Группа ${groupId} не найдена`);
const token = html.match(/name="csrfmiddlewaretoken" value="([^"]+)"/)?.[1];
if (!token) throw new Error('Не найден публичный CSRF-токен');
const cookie = page.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
const response = await fetch(base, {
  method: 'POST', signal: AbortSignal.timeout(30000),
  headers: {
    Accept: 'application/json', 'Content-Type': 'text/plain;charset=UTF-8',
    'X-Requested-With': 'XMLHttpRequest', 'X-CSRFToken': token,
    Cookie: cookie, Referer: base, Origin: new URL(base).origin,
  },
  body: JSON.stringify({ group_id: groupId, date_start: from, date_end: to, selected_lesson_type: 'typical' }),
});
if (!response.ok) throw new Error(`Расписание: HTTP ${response.status}`);
const data = await response.json();
if (data.search_for !== 'group_id' || !Array.isArray(data.schedule)) throw new Error('Изменился JSON источника');
const types = { 'Лекция': 'lecture', 'Практика': 'practice', 'Лабораторная': 'lab',
  'Экзамен': 'exam', 'Гос.экзамен': 'exam', 'Зачёт': 'credit', 'Диф.зачет': 'credit', 'Консультация': 'consultation' };
const lessons = [];
const returnedDates = new Set();
for (const week of data.schedule) {
  if (!week || Array.isArray(week) || typeof week !== 'object') continue;
  for (const day of Object.values(week)) {
    if (!Array.isArray(day) || !Array.isArray(day[0]) || typeof day[1] !== 'string') {
      throw new Error('Неизвестный формат дня');
    }
    const match = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(day[1]);
    if (!match) throw new Error(`Неизвестная дата: ${day[1]}`);
    const date = `${match[3]}-${match[2]}-${match[1]}`;
    if (date < from || date > to) continue;
    returnedDates.add(date);
    for (const row of day[0]) {
      if (!Array.isArray(row) || row.length < 8) throw new Error('Неизвестный формат занятия');
      const time = /^(\d{2}:\d{2})(?:\s*-\s*(\d{2}:\d{2}))?$/.exec(row[0]);
      const location = /^к\.\s*(.+?),\s*ауд\.\s*(.*)$/.exec(row[2]);
      const subgroupText = String(row[5]).trim();
      if (!time || (subgroupText && !/^\d+\s+подгруппа$/.test(subgroupText))) {
        throw new Error(`Неизвестные время/подгруппа у занятия ${row[7]}`);
      }
      lessons.push({
        id: `vogu:${row[7]}:${date}`, date, timeStart: time[1], timeEnd: time[2] ?? '',
        subject: row[4], teacher: row[3], room: location?.[2] ?? row[2],
        buildingId: location?.[1] ?? null, universityId: 'vogu',
        type: types[row[1]] ?? 'other', typeLabel: row[1], groupId,
        subgroup: subgroupText ? Number.parseInt(subgroupText, 10) : null,
      });
    }
  }
}
if (returnedDates.size === 0) throw new Error('Источник не вернул дат: старый снимок сохранён');
const fetchedAt = new Date().toISOString();
const snapshot = {
  schemaVersion: 1, universityId: 'vogu', groupId,
  lessons: [...new Map(lessons.map(lesson => [lesson.id, lesson])).values()],
  // Не объявляем весь семестр загруженным по одной непустой неделе.
  // Отмечаем только явно возвращённые источником даты, включая пустые учебные дни.
  loadedPeriods: [...returnedDates].sort().map(date => ({ from: date, to: date })),
  publishedPeriod: null, lastUpdated: fetchedAt,
  sourceUpdatedAt: data.last_update ?? null, source: 'snapshot',
};
const catalog = {
  universities: [{ id: 'vogu', name: 'Вологодский государственный университет', timeZone: 'Europe/Moscow' }],
  groups: groups.map(group => ({ id: String(group.id), name: group.name, universityId: 'vogu',
    course: Number(group.course), institute: group.institute })),
  teachers: embedded('jsonTeachers').map(teacher => ({ id: String(teacher.id), name: teacher.full_name, universityId: 'vogu' })),
};
await mkdir(directory, { recursive: true });
await writeFile(`${directory}/schedule-${groupId}.json`, JSON.stringify(snapshot, null, 2) + '\n');
await writeFile(`${directory}/catalog.json`, JSON.stringify(catalog, null, 2) + '\n');
console.log(JSON.stringify({ group: group.name, groupId, lessons: snapshot.lessons.length,
  returnedDays: returnedDates.size, requestedPeriod: { from, to }, fetchedAt }, null, 2));
