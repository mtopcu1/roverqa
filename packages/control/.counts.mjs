import D from 'better-sqlite3';
import * as sv from 'sqlite-vec';

const db = new D(process.argv[2], { readonly: true });
sv.load(db);
const q = (s) => db.prepare(s).all();
console.log(
  JSON.stringify({
    obs: q('select count(*) n from observations')[0].n,
    screens: q('select count(*) n from screens')[0].n,
    overlay_screens: q('select count(*) n from screens where key_overlay is not null')[0].n,
    pairs: q('select status, count(*) n from uncertain_pairs group by 1'),
    corrections: q('select kind, created_by, count(*) n from corrections group by 1,2'),
  }),
);
if (process.argv[3])
  console.log(
    q('select name, observation_count from screens order by name')
      .map((r) => `${r.observation_count}\t${r.name}`)
      .join('\n'),
  );
