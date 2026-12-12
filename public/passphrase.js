// Sync-passphrase generator and dependency-free strength rater. The passphrase is stretched with
// PBKDF2, but whoever holds a copy of the database can still guess offline, so weak ones are refused.
// Ported from Dosely's vault.ts minus zxcvbn (about 1 MB): a pattern-aware entropy estimate instead.
export const MIN_PASSPHRASE_LENGTH = 12;
const MIN_GENERATED_WORDS = 6;
const MIN_DISTINCT_WORDS = 4;
const MAX_RATED_LENGTH = 128;
const LABELS = ['Very weak', 'Weak', 'Fair', 'Strong', 'Very strong'];
const TOKEN_SEPARATORS = /[\s\-_.,:;/|\\‐-―·]+/u;
const LEET = { '@': 'a', 4: 'a', 8: 'b', 3: 'e', 1: 'i', 0: 'o', $: 's', 5: 's', 7: 't' };
const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm', '1234567890'];
// Natural-language letters are far more guessable than random ones (~2.8 bits/char for a word drawn
// from a big dictionary, vs 4.7 for random a-z), so plain words are charged this instead.
const WORD_CHAR_BITS = 2.8;
// The most-guessed passwords and words people build passphrases from; each occurrence costs 4 bits.
const COMMON = `password passw0rd qwerty letmein iloveyou admin welcome monkey dragon football baseball
sunshine princess shadow master superman trustno1 abc123 hello freedom whatever login starwars bare
amazon shopping secret passphrase computer internet access michael jordan harley ranger buster soccer
hockey batman killer george charlie andrew thomas jessica ashley daniel hunter summer winter mustang
changeme testing guest root default myself`.split(/\s+/);

const normalise = c => LEET[c] ?? c;

/** Uniform random integer in [0, n) by rejection sampling, so there is no modulo bias. */
function randomInt(n) {
  const limit = Math.floor(0x1_0000_0000 / n) * n;
  const buf = new Uint32Array(1);
  for (;;) {
    globalThis.crypto.getRandomValues(buf);
    if (buf[0] < limit) return buf[0] % n;
  }
}

export function generatePassphrase(words = 6) {
  const count = Math.max(1, Math.min(32, Number.isFinite(words) ? Math.floor(words) : 6));
  for (;;) {
    const out = [];
    for (let i = 0; i < count; i++) out.push(WORDS[randomInt(WORDS.length)]);
    // Drawn with replacement; a mostly-repeated draw (about one in a million) is redrawn so the result
    // always has the shape the rater recognises as its own.
    if (new Set(out).size >= Math.min(count, MIN_DISTINCT_WORDS) && (count < MIN_GENERATED_WORDS || !inOrder(out))) return out.join('-');
  }
}

/** What a token says once decoration is stripped: "Dog2" and "d0g1" both say "dog". */
function tokenStem(token) {
  const lower = token.toLowerCase();
  return (lower.replace(/\d+$/, '') || lower).replace(/[@$0-9]/g, normalise);
}

/** Is the whole of `t` (lowercase) one run (abc, 321, aaa), repeated chunk (abab) or keyboard walk? */
function isPatternOnly(t) {
  if (t.length < 3) return false;
  const codes = [...t].map(c => c.charCodeAt(0));
  const step = codes[1] - codes[0];
  if (Math.abs(step) <= 1 && codes.every((c, i) => !i || c - codes[i - 1] === step)) return true;
  for (let u = 1; u <= 4 && u * 2 <= t.length; u++) if ([...t].every((c, i) => i < u || c === t[i - u])) return true;
  return [...t].every((c, i) => !i || adjacent(t[i - 1], c));
}

const adjacent = (a, b) => ROWS.some(r => r.includes(a) && r.includes(b) && Math.abs(r.indexOf(a) - r.indexOf(b)) === 1);

/** Does lc[i] continue a chunk that already repeated (abcabc, ababab)? */
const repeatsChunk = (lc, i) => [2, 3, 4].some(k => i > k && lc[i] === lc[i - k] && lc[i - 1] === lc[i - 1 - k]);

/** The generator's own output: six or more distinct-enough list words joined by "-". */
const inOrder = list => list.every((x, i) => !i || list[i - 1] <= x) || list.every((x, i) => !i || list[i - 1] >= x);
function isGeneratedShape(text, tokens) {
  return tokens.length >= MIN_GENERATED_WORDS && /^[a-z]+(-[a-z]+)+$/.test(text) &&
    tokens.every(t => WORD_SET.has(t)) && new Set(tokens).size >= MIN_DISTINCT_WORDS && !inOrder(tokens); // "able-acid-acorn…" is a list
}

/** Estimated guess entropy in bits; only ever charges less for structure, never more. */
function estimateBits(p, tokens) {
  const chars = p.split('');
  const lc = chars.map(c => c.toLowerCase()[0]);
  const sep = chars.map(c => TOKEN_SEPARATORS.test(c));
  const body = chars.filter((_, i) => !sep[i]).join('');
  const pool = (/[a-z]/.test(body) ? 26 : 0) + (/[A-Z]/.test(body) ? 26 : 0) + (/\d/.test(body) ? 10 : 0) + (/[^A-Za-z\d]/.test(body) ? 33 : 0);
  const full = Math.log2(Math.max(pool, 2));
  // Separators are predictable (1 bit); so is a character continuing a run, walk or repeated chunk.
  const bits = chars.map((_, i) => {
    if (sep[i] || !i) return sep[i] ? 1 : full;
    const a = lc[i], b = lc[i - 1];
    return Math.abs(a.charCodeAt(0) - b.charCodeAt(0)) <= 1 || adjacent(b, a) || repeatsChunk(lc, i) ? 1 : full;
  });
  for (const m of p.matchAll(/[A-Za-z]+/g)) {
    if (!/^[A-Za-z][a-z]{3,}$/.test(m[0])) continue;
    for (let j = m.index; j < m.index + m[0].length; j++) bits[j] = Math.min(bits[j], WORD_CHAR_BITS);
  }
  // Common passwords/words (after leetspeak): every occurrence is 4 bits in total, longest first.
  const norm = lc.map(normalise).join('');
  const taken = new Array(p.length).fill(false);
  for (const w of COMMON.map(c => [...c].map(normalise).join('')).sort((a, b) => b.length - a.length)) {
    for (let at = norm.indexOf(w); at >= 0; at = norm.indexOf(w, at + 1)) {
      if (taken.slice(at, at + w.length).some(Boolean)) continue;
      for (let j = at; j < at + w.length; j++) { taken[j] = true; bits[j] = 0; }
      bits[at] = 4;
    }
  }
  // A token counts once whatever its case, leetspeak, counter or ending ("dog1 dog2", "apple apples");
  // a token that is a word of our list costs one pick from it, not its letters.
  const stems = tokens.map(t => tokenStem(p.slice(t.start, t.end)));
  const kept = [];
  for (const s of [...new Set(stems)].sort((a, b) => a.length - b.length)) if (!kept.some(k => k.length >= 4 && s.startsWith(k))) kept.push(s);
  const listCap = Math.log2(WORDS.length) + 3;
  const seen = new Set();
  let total = bits.reduce((n, b, i) => n + (sep[i] ? b : 0), 0);
  tokens.forEach((t, i) => {
    const rep = kept.find(k => stems[i] === k || (k.length >= 4 && stems[i].startsWith(k)));
    if (seen.has(rep)) return;
    seen.add(rep);
    const sum = bits.slice(t.start, t.end).reduce((n, b) => n + b, 0);
    total += WORD_SET.has(stems[i]) ? Math.min(sum, listCap) : sum;
  });
  return total;
}

export function ratePassphrase(text) {
  const input = String(text ?? '');
  const p = input.slice(0, MAX_RATED_LENGTH);
  const done = score => {
    const ok = input.length >= MIN_PASSPHRASE_LENGTH && score >= 3;
    const hint = ok ? '' : input.length < MIN_PASSPHRASE_LENGTH ? `Use at least ${MIN_PASSPHRASE_LENGTH} characters.` : 'Add more words or characters that don’t follow a pattern.';
    return { score, label: LABELS[score], ok, hint };
  };
  if (!p) return done(0);
  const tokens = [];
  p.split('').forEach((c, i) => {
    if (TOKEN_SEPARATORS.test(c)) return;
    if (i && !TOKEN_SEPARATORS.test(p[i - 1])) tokens.at(-1).end = i + 1;
    else tokens.push({ start: i, end: i + 1 });
  });
  // Rated on the whole text up to 1 KB: a 32-word generated passphrase is longer than the rated slice.
  const words = input.slice(0, 1024).split(TOKEN_SEPARATORS).filter(Boolean);
  if (isGeneratedShape(input.slice(0, 1024), words)) return done(4);
  const bits = estimateBits(p, tokens);
  let score = bits < 28 ? 0 : bits < 40 ? 1 : bits < 52 ? 2 : bits < 64 ? 3 : 4;
  const lower = tokens.map(t => p.slice(t.start, t.end).toLowerCase());
  // Each rule below can only lower the score.
  if (lower.length >= 4) {
    const up = lower.every((x, i) => !i || lower[i - 1] <= x), down = lower.every((x, i) => !i || lower[i - 1] >= x);
    if (up || down) score = Math.min(score, 1); // a list in order, not independent picks
  }
  if (lower.length >= 3 && lower.slice(0, 16).filter(isPatternOnly).length * 2 >= Math.min(lower.length, 16)) score = Math.min(score, 1);
  if (p.length >= 8) {
    const lc = [...p.toLowerCase()], streams = [[], []];
    lc.forEach((c, i) => streams[i % 2].push(c));
    if (streams.some(s => s.length >= 4 && isPatternOnly(s.join('')))) score = Math.min(score, 1); // a1b2c3d4
  }
  if (p.length < MIN_PASSPHRASE_LENGTH) score = Math.min(score, 2);
  return done(score);
}

// prettier-ignore
export const WORDS = `
able acid acorn actor adapt adult agent agree ahead aim alarm album alert alive allow alone alpha
amber ample angel anger angle ankle apple april apron arena argue arise armor army arrow ash aside
asset atlas attic audio aunt autumn avoid awake award aware axis baby back bacon badge bagel baker
ball bamboo band bank barn basic basil basin batch beach bean bear beat beauty bed bee beef bell
belt bench berry bike bill bird black blade blank blast bleak blend bless blink bliss block bloom
blue board boat bold bone bonus book boot boss bottle bowl box brain brake brave bread brick bride
brief bright bring broad brook broom brown brush bubble bucket build bulb bunch burn burst bus bush
butter button buy cabin cable cactus cake calm camel camp canal candle candy canoe canvas canyon
cap cape card cargo carpet carrot cart case cash castle cat catch cave cedar ceiling cell cellar
chain chair chalk champ change chart chase cheap check cheek cheese cherry chess chest chick chief
child chill chime chip choir chord circle city civil claim clam clap class clay clean clear clerk
click cliff climb clip clock close cloth cloud clover clown club clue coach coal coast coat cobra
cocoa code coffee coin cold collar color comb comet comic cook cool copper coral cord corn cost
cotton couch cough count court cover cow crab craft crane crash crate crayon cream creek crew crib
crisp crop cross crowd crown crumb crush crystal cube cup curl curve cycle daily daisy dance dare
dark dash date dawn day deal dear deck deep deer delta denim dense desk detail dial diary dice diet
dig dime dinner dirt dish ditch dive dizzy dock doctor dog doll dome donut door dose dot dove down
dozen draft dragon draw dream dress drift drill drink drive drop drum dry duck dune dusk dust duty
dwarf eagle early earth ease east easy echo edge egg eight elbow elder elf elm email ember empty
end enemy energy engine enjoy enter envoy equal error essay even event ever exact exam extra eye
fable face fact fade fair fairy faith fall false fame fan farm fast fat fault feast fed feel fence
fern ferry fever few field fig fight file fill film final find fine finger fire firm first fish
fist five fix flag flame flash flat flavor fleet flint float flock flood floor flour flow flower
fluid flute fly foam fog foil fold folk food foot force forest fork form fort forty fossil four fox
frame free fresh friend frog front frost fruit fudge fuel full fun funny fur future gadget gain
game garden garlic gas gate gear gem ghost giant gift ginger giraffe girl give glad glass glide
globe glove glow glue goal goat gold golf good goose grace grade grain grand grape grass gravel
gray great green greet grid grill grin grip groom group grove grow guard guess guest guide guitar
gum gym habit hair half hall hammer hand happy harbor hard harp hat hawk hay hazel head heal heap
heart heat heavy hedge heel helm help hen herb hero hill hint hip hive hobby hockey hold hole holy
home honey hood hook hope horn horse hose hotel hour house human humble hunt hurry hut ice icon
idea igloo image inch index ink inn insect iron island ivory ivy jacket jade jam jar jazz jelly jet
jewel job join joke jolly joy judge juice jump jungle junior just kayak keen keep kettle key kick
kid kind king kiss kit kite kitten kiwi knee knife knit knob knock knot know label lace ladder lady
lake lamb lamp land lane lap large laser last late laugh lava lawn layer lazy leaf lean leap learn
leash leave left leg lemon lend lens leopard lesson letter level lever lid life lift light lily
limb lime line link lion lip list live lizard load loaf lobby local lock lodge log lone long look
loop lost loud love low luck lunch lung magic maid mail main major maker mall mango maple marble
march mark market mask mast match math maze meadow meal meat medal melon melt memo mend menu mercy
mesh metal meter mice middle mild mile milk mill mind mine mint minus mirror mist mitt mix model
moist mole mom money monk month moon moose moral moss moth motor mount mouse mouth move movie mud
mug mule music nail name nap navy neat neck needle nerve nest net never new news next nice night
nine noble nod noise noon north nose note novel nurse nut oak oar oasis oat ocean offer office
often oil old olive omen once onion open opera orange orbit order organ otter ounce outer oval oven
owl own ox oxygen oyster pace pack paddle page pail paint pair palace palm pan panda panel pants
paper parade park parrot party pasta paste patch path pause paw pea peace peach peak pear pearl
pedal peel pen pencil penny pepper perch pet phone photo piano pick picnic pie piece pig pilot pine
pink pipe pitch pizza place plain plan plane plant plate play plaza plot plug plum plus pocket poem
point polar pole pond pony pool poppy porch port post pot pouch powder power prefer press price
pride print prize pull pulse pump punch pupil puppy pure purple purse puzzle quack quail quake
queen quest quick quiet quilt quiz rabbit race radio raft rail rain raise ranch range rapid rare
raven razor reach read ready real reef relax relay rent rest rib rice rich ride ridge right ring
rinse ripe rise river road roast robe robin robot rock rocket roll roof room root rope rose rough
round route row royal rub ruby rug rule run rust sad saddle safe sage sail salad salt sand sauce
saw scale scarf scene school score scout screen screw sea seal seat seed sell send sense serve
seven shade shadow shake shape share shark sharp shed sheep sheet shelf shell shield shift shine
ship shirt shoe shop shore short show shy side sign silk silver simple sing sink sip sister six
size skate sketch ski skill skin skirt sky slate sleep slice slide slim slope slow small smart
smell smile smoke snack snail snake snow soap sock sofa soft soil solar solid song soon sound soup
south space spare spark speak speed spell spice spider spin spoon sport spot spray spring spy
square squid stable staff stage stair stamp stand star start state steam steel stem step stick
still stone stool store storm story stove straw stream street string strip strong studio study
sugar suit summer sun super swan sweet swim swing sword syrup table tail talk tall tame tank tape
task taste tea teach team tear tent term test thank theme thick thin think three throw thumb
thunder ticket tide tie tiger tile time tiny tip tire title toad toast today toe tomato tone tongue
tool tooth top torch total touch towel tower town toy track trade trail train trap tray tree trend
trial tribe trick trip truck true trunk trust truth tub tulip tuna tune tunnel turn turtle twin
twist uncle under union unit upper urban urge use usual vacuum valley value van vase vault vein
velvet verb verse vest video view villa vine violet violin visit vital voice volume vote wage wagon
waist wait wake walk wall walnut want warm wash wasp watch water wave wax way weak wealth weave web
week weigh well west whale wheat wheel whip white whole wide wife wild willow win wind window wine
wing winter wire wise wish witch wolf woman wonder wood wool word work world worm worth wrap wrist
write yacht yard yarn year yellow yes yoga yogurt young youth zebra zero zest zinc zip zone zoo
`.trim().split(/\s+/);

const WORD_SET = new Set(WORDS);
