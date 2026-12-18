// Изолированная сборка данных для Vogy Pages. Только стандартные модули Node.
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, mkdtemp, copyFile, appendFile, lstat } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
export const dataFiles = ['catalog.json', 'schedule-vogu.json', 'schedule-210.json'];
export const manifest = 'schedule-version.json';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const valid = (condition, message) => { if (!condition) throw Error(message); };
const plus = (d, n) => new Date(Date.parse(d+'T12:00:00Z') + n*86400000).toISOString().slice(0,10);

export function period(now = new Date()) {
  const today = new Intl.DateTimeFormat('sv-SE', {timeZone:'Europe/Moscow'}).format(now);
  const monday = plus(today, -(new Date(today).getUTCDay()+6)%7);
  return {from:plus(monday,-49),to:plus(monday,47)};
}

export async function collect(from,to) {
  // На каждом запуске начинаем с пустой папки, без файлов прежних преподавателей.
  const scratch = await mkdtemp(join(tmpdir(),'vogy-'));
  const scripts = join(scratch,'scripts');
  await mkdir(scripts);
  for (const name of ['import-vogu.mjs','import-vogu-teachers.mjs','pack-teacher-schedules.mjs'])
    await copyFile(join(here,name), join(scripts,name));
  const run = (file,target) => execFileSync(process.execPath,['--use-system-ca',join(scripts,file),target,from,to],
    {stdio:'inherit',env:{...process.env,VOGY_REQUIRE_COMPLETE:'1'}});
  run('import-vogu.mjs','210');
  run('import-vogu-teachers.mjs','--all');
  return join(scratch,'public','data');
}

function checkCatalog(rows) {
  valid(Array.isArray(rows) && rows.length, 'Пустой каталог');
  const ids = new Set();
  for (const item of rows) {
    valid(item.universityId==='vogu' && /^\d+$/.test(item.id) && !ids.has(item.id)
      && typeof item.name==='string' && item.name.trim(), 'Повреждён справочник');
    ids.add(item.id);
  }
  return ids;
}

export function inspect([catalog,bundle,fast], {from,to}, previous) {
  valid(from < to && plus(from,96)===to, 'Неверный период');
  const groups = checkCatalog(catalog.groups), staff = checkCatalog(catalog.teachers);
  valid(catalog.universities?.some(u=>u.id==='vogu') && catalog.groups.every(g=>Number.isInteger(g.course)&&g.course>0),
    'Неверная структура каталога');
  for(const item of [bundle,fast])
    valid(item.schemaVersion===1 && item.universityId==='vogu' && item.lessons,'Неверный формат расписания');
  valid(fast.groupId==='210' && groups.has('210') && Array.isArray(fast.lessons), 'Отсутствует группа 210');
  const days = new Set();
  for(let day=from; day<=to; day=plus(day,1)) if(new Date(day).getUTCDay()!==0) days.add(day);
  function full(row) {
    return Array.isArray(row.loadedPeriods) && [...days].every(day=>
      row.loadedPeriods.some(p=>p.from<=day && p.to>=day));
  }
  const lessons = Object.values(bundle.lessons);
  const references = new Set();
  valid(lessons.length && Object.keys(bundle.teachers).length===staff.size, 'Выгружены не все преподаватели');
  for(const {id,name} of catalog.teachers) {
    const row = bundle.teachers[id];
    valid(row && row.name===name && full(row) && Array.isArray(row.lessonIds), 'Неполные данные преподавателя '+id);
    for(const key of row.lessonIds) {
      valid(Object.hasOwn(bundle.lessons,key),'Пропущено занятие '+key);
      references.add(key);
    }
  }
  valid(references.size===lessons.length && full(fast), 'Неполная сетка расписания');
  const counts = {};
  for(const lesson of [...lessons,...fast.lessons]) {
    valid(days.has(lesson.date) && groups.has(lesson.groupId) && typeof lesson.subject==='string'
      && lesson.subject.trim() && /^\d\d:\d\d$/.test(lesson.timeStart), 'Неизвестная группа, дата или предмет');
  }
  for(const lesson of lessons) counts[lesson.date]=(counts[lesson.date]??0)+1;
  valid(fast.lessons.every(l=>l.groupId==='210'), 'Получена другая группа');
  const firstGroup = lessons.filter(l=>l.groupId==='210');
  valid(fast.lessons.length || !firstGroup.length, 'Пустая стартовая группа при наличии занятий у преподавателей');
  valid(!fast.lessons.length || firstGroup.length, 'В общей выгрузке пропала стартовая группа');
  const groupDates = new Set(fast.lessons.map(l=>l.date));
  valid(firstGroup.every(l=>groupDates.has(l.date)), 'В стартовой группе пропущен учебный день');
  if (previous) {
    valid(groups.size >= previous.groups*0.9 && staff.size >= previous.teachers*0.9,'Резкое сокращение справочника');
    let before=0,after=0;
    for(const [date,count] of Object.entries(previous.counts)) if(days.has(date)) {
      valid(count<30 || (counts[date]??0)>0,'Исчез целый учебный день '+date);
      before+=count; after+=counts[date]??0;
    }
    valid(before<100 || after>=before*0.75, 'На совпадающих датах исчезло более четверти занятий');
  }
  return {groups:groups.size,teachers:staff.size,lessons:lessons.length,counts};
}

export async function prepare(dataDir, output, dates, previous, app, stamp = new Date().toISOString()) {
  const input = await Promise.all(dataFiles.map(name=>json(join(dataDir,name))));
  const [catalog,bundle,fast] = input;
  const stats = inspect(input,dates,previous);
  // Случайная перестановка строк и время скачивания не считаются заменой пар.
  const sortById = (a,b) => Number(a.id)-Number(b.id);
  catalog.groups.sort(sortById); catalog.teachers.sort(sortById);
  const order = (a,b) => a.date.localeCompare(b.date)||a.timeStart.localeCompare(b.timeStart)||a.id.localeCompare(b.id);
  fast.lessons.sort(order);
  bundle.lessons=Object.fromEntries(Object.entries(bundle.lessons).sort(([a],[b])=>a<b?-1:a>b?1:0));
  for (const teacher of Object.values(bundle.teachers)) teacher.lessonIds.sort();
  bundle.groupIds=catalog.groups.map(g=>g.id);
  const revision = sha(JSON.stringify(input, (k,v) =>
    ['lastUpdated','sourceUpdatedAt','revision'].includes(k) ? undefined : v));
  const changed=revision!==previous?.revision;
  const updatedAt=changed?stamp:previous.updatedAt;
  for (const row of [...Object.values(bundle.teachers),fast]) row.lastUpdated=updatedAt;
  const files={};
  await mkdir(output,{recursive:true});
  for (const [i,name] of dataFiles.entries()) {
    const bytes=JSON.stringify({...input[i],revision});
    files[name]=sha(bytes);
    await writeFile(join(output,name),bytes);
  }
  const meta={schema:1,revision,app,updatedAt,...dates,...stats,files};
  await writeFile(join(output,manifest),JSON.stringify(meta)+'\n');
  return {deploy:changed||previous?.app!==app,meta};
}

export async function copyApp(site,output,files) {
  const hash=createHash('sha256');
  valid(['index.html','sw.js','manifest.webmanifest'].every(name=>files.includes(name)), 'Нет файлов Vogy');
  await mkdir(output,{recursive:true});
  for(const name of [...files].sort()) {
    valid(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:css|html|js|webmanifest|woff2|webp|svg|jpg|png)$/.test(name),
      'Неожиданный файл '+name);
    const file=join(site,name);
    valid((await lstat(file)).isFile(),'Необычный тип файла');
    const data=await readFile(file);
    if (name==='index.html') valid(data.includes('/university-schedule-web/') && !data.includes('myvogy.ru'),
      'Ожидалась страница расписания');
    hash.update(name).update(sha(data));
    if(resolve(site)!==resolve(output))await writeFile(join(output,name),data);
  }
  return hash.digest('hex');
}

async function current() {
  const base='https://taper0.github.io/university-schedule-web/';
  const response=await fetch(base+manifest+'?check='+Date.now(),{redirect:'error',signal:AbortSignal.timeout(25000)});
  if(response.status===404)return null;
  valid(response.ok,'Не удалось проверить предыдущую публикацию');
  const info=await response.json();
  valid(info.schema===1 && info.counts && info.revision && info.updatedAt,'Неизвестная версия данных на сайте');
  return info;
}

async function main() {
  const root=resolve(here,'..');
  const packaged=process.argv.includes('--packaged');
  const feed=process.argv.includes('--feed');
  const previous=await current();
  if(feed)valid(previous, 'Не удалось прочитать действующую версию Pages');
  const baseline=await json(join(root,manifest));
  // Keep the existing manual four-file upload path for a newer verified local import.
  const uploaded=feed && process.env.GITHUB_EVENT_NAME==='push' &&
    Date.parse(baseline.updatedAt)>Date.parse(previous.updatedAt) && baseline.revision!==previous.revision;
  const out=await mkdtemp(join(process.env.RUNNER_TEMP||tmpdir(),'vogy-pages-'));
  const app=await copyApp(root,out,await json(join(here,'site.json')));
  const dates=packaged||uploaded?baseline:period();
  if (packaged||uploaded) {
    valid(!previous || previous.revision===baseline.revision || previous.updatedAt<=baseline.updatedAt,
      'На сайте уже есть более свежие данные. Запустите обновление с сайта ВоГУ.');
    for(const file of dataFiles)valid(sha(await readFile(join(root,file)))===baseline.files[file],'Снимок повреждён');
  }
  const build=(source,range,stamp)=>prepare(source,out,range,previous??baseline,app,stamp);
  const {meta,deploy}=feed&&!uploaded
    ? await (await import('./read-feed.mjs')).fetchFeed(previous,period,dataFiles,build)
    : await build(packaged||uploaded?root:await collect(dates.from,dates.to),
        {from:dates.from,to:dates.to},packaged||uploaded?baseline.updatedAt:undefined);
  if(packaged||uploaded)valid(meta.revision===baseline.revision,'Версия данных не совпадает');
  const publish=packaged || deploy || !previous;
  console.log('[vogy] revision '+meta.revision+' updatedAt '+meta.updatedAt+' publish='+publish);
  console.log({from:meta.from,to:meta.to,teachers:meta.teachers,groups:meta.groups,lessons:meta.lessons,publish});
  if(process.env.GITHUB_OUTPUT)await appendFile(process.env.GITHUB_OUTPUT,'publish='+publish+'\npath='+out+'\n');
  else console.log(out);
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try {await main()}
  catch(error) {
    if(!error.network || process.env.VOGY_RETRY_RUNNER!=='true' || !process.env.GITHUB_OUTPUT) throw error;
    console.log('[vogy] Connection failed. Retry on a fresh runner.');
    await appendFile(process.env.GITHUB_OUTPUT,'publish=false\nretry=true\n');
  }
}
