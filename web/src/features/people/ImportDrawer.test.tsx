import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ApiProvider } from '@/api/provider';
import { createMockClient } from '@/api/mock/client';
import type { ApiClient } from '@/api/client';
import type { ImportInput } from '@/api/types';
import PeoplePage from './PeoplePage';
import { SAMPLE_CSV } from './ImportDrawer';

const CSV = [
  'Name,Mobile,E-mail,Company,City',
  'Imp One,98765 00001,imp1@import.example,Acme,Pune',
  'Imp Two,98765 00002,,Beta,Delhi',
  'Imp Three,,imp3@import.example,Gamma,Goa',
  'Imp Four,98765 00004,imp4@import.example,Delta,Agra',
  'Imp Five,98765 00005,imp5@import.example,Eps,Kota',
  'Imp Six,98765 00006,imp6@import.example,Zeta,Jaipur',
  'Broken,12,not-an-email,Eta,Surat',
].join('\n');
const file = (text: string, name = 'people.csv') => new File([text], name, { type: 'text/csv' });

function setup(client?: ApiClient) {
  const c = client ?? createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
  render(<ApiProvider client={c}><MemoryRouter initialEntries={['/people']}><Routes><Route path="/people" element={<PeoplePage />} /></Routes></MemoryRouter></ApiProvider>);
  return c;
}
const open = async () => { await userEvent.click(await screen.findByRole('button', { name: /Import CSV/ })); return screen.findByRole('dialog'); };

describe('Import people', () => {
  beforeEach(() => { window.localStorage.clear(); });

  it('opens from the page action, shows the sample link, and keeps Import disabled until a file and a choice exist', async () => {
    setup();
    const dlg = await open();
    expect(within(dlg).getByRole('heading', { name: 'Import people' })).toBeInTheDocument();
    const sample = within(dlg).getByRole('link', { name: 'Download sample CSV' });
    expect(sample).toHaveAttribute('download', 'people-sample.csv');
    expect(decodeURIComponent(sample.getAttribute('href')!)).toContain(SAMPLE_CSV.split('\n')[0]);
    expect(within(dlg).getByRole('button', { name: 'Import' })).toBeDisabled();
    expect(within(dlg).getByRole('group', { name: /How do you know these people/ })).toBeInTheDocument();
    for (const l of ['They contacted us first', 'They are existing customers', 'It is a cold list']) expect(within(dlg).getByLabelText(new RegExp(l))).toBeInTheDocument();
  });

  it('previews the first 5 rows with the detected columns and imports with the chosen consent and DND list', async () => {
    const seen: ImportInput[] = [];
    const base = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
    const spy: ApiClient = { ...base, contacts: { ...base.contacts, import: async (i) => { seen.push(i); return base.contacts.import(i); } } };
    setup(spy);
    const user = userEvent.setup();
    const dlg = await open();
    await user.upload(within(dlg).getByLabelText('CSV file'), file(CSV));
    const prev = await within(dlg).findByRole('table', { name: 'First rows' });
    expect(within(dlg).getByText(/Found columns: Name, Phone, Email, Company/)).toBeInTheDocument();
    expect(within(prev).getAllByRole('row')).toHaveLength(6); // header + first 5
    expect(within(prev).getByText('Imp One')).toBeInTheDocument();
    expect(within(prev).queryByText('Broken')).toBeNull();
    expect(within(dlg).getByText('Showing the first 5 of 7 rows.')).toBeInTheDocument();
    const go = within(dlg).getByRole('button', { name: 'Import 7 people' });
    expect(go).toBeDisabled(); // consent still required
    await user.click(within(dlg).getByLabelText(/They are existing customers/));
    await user.upload(within(dlg).getByLabelText('Do-not-call list'), file('phone\n9876500002\n', 'dnd.csv'));
    expect(await within(dlg).findByText(/dnd.csv, 2 lines/)).toBeInTheDocument();
    expect(go).toBeEnabled();
    await user.click(go);
    const res = await screen.findByRole('status', { name: 'Import result' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ consent: 'existing_contact', dnd: expect.stringContaining('9876500002') });
    expect(within(res).getByRole('heading', { name: '6 people added' })).toBeInTheDocument();
    expect(within(res).getByText(/Marked as: They are existing customers/)).toBeInTheDocument();
    expect(within(res).getByText('Not valid').previousElementSibling).toHaveTextContent('1');
    expect(within(res).getByText(/Row 8/)).toBeInTheDocument();
    expect(within(res).getByText(/No valid email or phone number/)).toBeInTheDocument();
    await user.click(within(dlg).getByRole('button', { name: 'Done' }));
    // the People table refreshed with the new rows
    expect(await screen.findByRole('row', { name: 'Imp One' })).toBeInTheDocument();
  });

  it('counts a second import of the same file as duplicates', async () => {
    setup();
    const user = userEvent.setup();
    for (const expectCreated of ['6 people added', 'No one was added']) {
      const dlg = screen.queryByRole('dialog') ?? (await open());
      await user.upload(within(dlg).getByLabelText('CSV file'), file(CSV));
      await user.click(within(dlg).getByLabelText(/It is a cold list/));
      await user.click(within(dlg).getByRole('button', { name: 'Import 7 people' }));
      expect(await within(dlg).findByRole('heading', { name: expectCreated })).toBeInTheDocument();
      if (expectCreated === 'No one was added') expect(within(dlg).getByText('Already in your list').previousElementSibling).toHaveTextContent('6');
      else await user.click(within(dlg).getByRole('button', { name: 'Import another file' }));
    }
  });

  it('says so when the file has no phone or email column, and does not allow the import', async () => {
    setup();
    const user = userEvent.setup();
    const dlg = await open();
    await user.upload(within(dlg).getByLabelText('CSV file'), file('name,company\nAsha,Acme\n'));
    expect(await within(dlg).findByText(/could not find a phone or email column/)).toBeInTheDocument();
    await user.click(within(dlg).getByLabelText(/It is a cold list/));
    expect(within(dlg).getByRole('button', { name: /^Import/ })).toBeDisabled();
  });

  it('shows the server error in the drawer and keeps the file so it can be retried', async () => {
    const base = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
    let n = 0;
    setup({ ...base, contacts: { ...base.contacts, import: async (i) => { if (!n++) throw new Error('Too many tries. Wait a few minutes and try again.'); return base.contacts.import(i); } } });
    const user = userEvent.setup();
    const dlg = await open();
    await user.upload(within(dlg).getByLabelText('CSV file'), file(SAMPLE_CSV));
    await user.click(within(dlg).getByLabelText(/They contacted us first/));
    await user.click(within(dlg).getByRole('button', { name: 'Import 3 people' }));
    expect(await within(dlg).findByRole('alert')).toHaveTextContent('Too many tries');
    await user.click(within(dlg).getByRole('button', { name: 'Import 3 people' }));
    expect(await within(dlg).findByRole('heading', { name: '3 people added' })).toBeInTheDocument();
  });
});

describe('Import people, empty workspace', () => {
  it('offers Import CSV in the empty state', async () => {
    const base = createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });
    setup({ ...base, contacts: { ...base.contacts, list: async () => [] } });
    const empty = (await screen.findByRole('heading', { name: 'No people yet' })).parentElement!;
    await userEvent.click(within(empty).getByRole('button', { name: /Import CSV/ }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });
});
