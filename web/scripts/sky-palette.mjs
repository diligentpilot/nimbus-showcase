// Time-of-day sky palettes (v2 Cloud). Mirrored in src/lib/sky.ts (a unit test asserts they match). Checked by scripts/contrast.mjs.
export const periods = ['morning', 'day', 'evening', 'night'];
// Light-theme app sky: gradient stops top -> bottom (sky1, sky2, sky3). Text placed directly on the sky must pass AA on ALL stops.
// "night" in the light theme is a calm dusk blue; the real night sky is the dark theme.
export const appSkyLight = {
  morning: ['#C6E1F6', '#F7E3D6', '#FFF3E3'],
  day: ['#B5DEF7', '#D3ECFB', '#EEF8FE'],
  evening: ['#B9CDEB', '#F1D5CC', '#FFE8C8'],
  night: ['#BDD0EC', '#D2DEF0', '#E8EFF9'],
};
// Dark-theme app sky: soft slate night, the same for every period.
const slate = ['#3A455B', '#48546E', '#566280'];
export const appSkyDark = { morning: slate, day: slate, evening: slate, night: slate };
// Hero (Nimbus home) palette: [top, bottom, primary text, secondary text]; light = sky stops 1 and 3, dark = slate.
export const welcome = {
  morning: ['#C6E1F6', '#FFF3E3', '#2A2E35', '#4B5563'],
  day: ['#B5DEF7', '#EEF8FE', '#2A2E35', '#4B5563'],
  evening: ['#B9CDEB', '#FFE8C8', '#2A2E35', '#4B5563'],
  night: ['#3A455B', '#566280', '#F4F7FB', '#E2E8F2'],
};
