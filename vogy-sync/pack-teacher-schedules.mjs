import { readFile, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const rawDirectory = fileURLToPath(new URL('../data-import/vogu-teachers/', import.meta.url));
const output = fileURLToPath(new URL('../public/data/schedule-vogu.json', import.meta.url));
function mergePeriods(periods) {
  const merged = [];
  for (const period of [...periods].sort((a,b)=>a.from.localeCompare(b.from))) {
    const last = merged.at(-1);
    const next = last && new Date(Date.parse(`${last.to}T12:00:00Z`)+86400000).toISOString().slice(0,10);
    if (last && period.from <= next) last.to = last.to > period.to ? last.to : period.to;
    else merged.push({...period});
  }
  return merged;
}
export async function packTeacherSchedules() {
  const catalog = JSON.parse(await readFile(new URL('../public/data/catalog.json', import.meta.url), 'utf8'));
  const names = new Map((catalog.teachers ?? []).map(t=>[t.id,t.name]));
  const lessons = {}, teachers = {};
  const files = (await readdir(rawDirectory)).filter(f=>/^teacher-\d+\.json$/.test(f)).sort();
  for (const filename of files) {
    const snapshot = JSON.parse(await readFile(resolve(rawDirectory,filename),'utf8'));
    if (snapshot.schemaVersion !== 1 || snapshot.universityId !== 'vogu') throw Error(`Неверный снимок: ${filename}`);
    const ids = [];
    for (const lesson of snapshot.lessons) {
      const {id,teacher,universityId,...data} = lesson;
      if (lessons[id] && JSON.stringify(lessons[id]) !== JSON.stringify(data)) throw Error(`Конфликт занятия ${id}`);
      lessons[id] = data;
      ids.push(id);
    }
    teachers[snapshot.teacherId] = {name:names.get(snapshot.teacherId) ?? snapshot.lessons[0]?.teacher ?? snapshot.teacherId,
      lessonIds:[...new Set(ids)], loadedPeriods:mergePeriods(snapshot.loadedPeriods), publishedPeriod:snapshot.publishedPeriod,
      lastUpdated:snapshot.lastUpdated,sourceUpdatedAt:snapshot.sourceUpdatedAt,source:snapshot.source};
  }
  if (!files.length) throw Error('Нет снимков преподавателей для упаковки');
  await writeFile(output,JSON.stringify({schemaVersion:1,universityId:'vogu',lessons,teachers}));
  console.log(JSON.stringify({bundle:output,teachers:files.length,lessons:Object.keys(lessons).length}));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await packTeacherSchedules();
