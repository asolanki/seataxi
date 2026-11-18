/**
 * The game's typefaces, self-hosted (all SIL Open Font License). See the design language:
 * Overpass for signs and the driver app, Doto for LED dot matrix (top-light, headsign),
 * DSEG for the 7/14-segment taxi meter, Rubik black italic for arcade combos and speech
 * bubbles, IBM Plex Mono for thermal receipts.
 */
import '@fontsource/overpass/600.css';
import '@fontsource/overpass/800.css';
import '@fontsource/overpass/900.css';
import '@fontsource/doto/700.css';
import '@fontsource/doto/900.css';
import '@fontsource/rubik/800-italic.css';
import '@fontsource/rubik/900-italic.css';
import '@fontsource/ibm-plex-mono/500.css';
import '@fontsource/ibm-plex-mono/700.css';
import dseg7 from 'dseg/fonts/DSEG7-Classic/DSEG7Classic-Bold.woff2?url';
import dseg14 from 'dseg/fonts/DSEG14-Classic/DSEG14Classic-Bold.woff2?url';

const style = document.createElement('style');
style.textContent = `
  @font-face { font-family: 'DSEG7'; src: url(${dseg7}) format('woff2'); font-display: block; }
  @font-face { font-family: 'DSEG14'; src: url(${dseg14}) format('woff2'); font-display: block; }
`;
document.head.append(style);
