// Help texts, loaded on first use so they stay out of app.js's size budget.
const AMO = 'https://addons.mozilla.org/firefox/addon/bare-bridge/'; // desktop only, like the listing

/** The "Set up Bare Bridge" dialog: [title, html]. */
export function setup(icon, ua) {
  const fx = /Firefox\//.test(ua) && !/Android|Mobile/.test(ua);
  const amo = (text, cls = 'text-button') => `<a class="${cls}" href="${AMO}" target="_blank" rel="noopener noreferrer">${text}</a>`;
  const steps = list => `<ol class="steps">${list.map(step => `<li><span>${step}</span></li>`).join('')}</ol>`;
  return ['Set up Bare Bridge', `<p id="bridge-setup">Bare Bridge is a small extension that lets Bare search Amazon live and send your cart to Amazon, using your own browser. No account, no API key, no affiliate tags.</p>${fx ? `
    ${steps([`${amo('Open Bare Bridge on Firefox Add-ons')} and select <strong>Add to Firefox</strong>.`, 'Allow access to <code>amazon.com</code> if Firefox asks.', 'Come back here. Bare connects on its own (or reload).'])}
    <div class="form-actions"><button class="button secondary" data-action="close-dialog">Not now</button>${amo(`Add to Firefox${icon('external')}`, 'button')}</div>` : `
    ${steps(['Download Bare Bridge and extract the ZIP.', 'On desktop Chrome or Edge, open <code>chrome://extensions</code> or <code>edge://extensions</code>, turn on <strong>Developer mode</strong>, then select <strong>Load unpacked</strong>.', 'Choose the extracted folder containing <code>manifest.json</code>, then reload Bare.'])}
    <p class="muted">On Firefox? ${amo('Get Bare Bridge from Firefox Add-ons')}. Store listings for Chrome and Edge are coming soon.</p>
    <div class="form-actions"><button class="button secondary" data-action="close-dialog">Done</button><a class="button" href="./bare-cart-helper.zip" download>Download Bare Bridge</a></div>`}`];
}

const STEPS = [
  ['Find something worth keeping', 'With the free Bare Bridge extension, Bare searches Amazon live from your own browser and shows quiet, ad-free results. Without it, search on Amazon and add the product link here.'],
  ['Make it yours', 'Save products, organize them into lists, and add a note. Everything stays in this browser; clearing site data removes your saved items.'],
  ['Finish on Amazon', 'Bare Bridge sends your items and quantities to your Amazon cart. You can also open each listing and add it yourself. Review your Amazon cart before paying.'],
];
/** The How it works tab of the settings window. */
export const how = () => `<p>Bare is a small, independent client for Amazon US. No account, no API key, no ads, no affiliate tags.</p><ol class="steps">${STEPS.map(([title, text]) => `<li><div><h3>${title}</h3><p>${text}</p></div></li>`).join('')}</ol><div class="data-tools"><button class="button secondary" data-action="setup">Set up Bare Bridge</button></div>`;
