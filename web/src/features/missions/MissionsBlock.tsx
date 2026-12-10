import { Link } from 'react-router-dom';
import { useMissions } from '@/api/hooks';
import { MissionState, achievedWords } from './words';
import '../agents/agents.css';

/** The missions on the Agents page. Shows nothing until there is one: missions are started by telling Nimbus the result you want. */
export function MissionsBlock() {
  const { data, isError } = useMissions();
  if (isError) return <p className="ag-muted" style={{ fontSize: 13 }}>Missions could not load.</p>;
  if (!data?.length) return null;
  return (
    <section className="tile ag-sec" aria-label="Missions"><h3>Missions</h3>
      <ul aria-label="Missions" style={{ fontSize: 13 }}>{data.map((m) => (
        <li key={m.id} className="ag-kv" style={{ flexWrap: 'wrap', gap: 8 }}>
          <span><Link to={`/missions/${m.id}`}><b>{m.name}</b></Link><span className="ag-muted" style={{ display: 'block' }}>{m.goal}</span></span>
          <span style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}><MissionState mission={m} /><b>{achievedWords(m)}</b><span className="ag-muted">{m.progress.contacted} of {m.progress.people} contacted</span></span>
        </li>
      ))}</ul>
    </section>
  );
}
