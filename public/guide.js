// Help dialogs, loaded on first use so they stay out of app.js's size budget. Each returns [title, html].
const AMO = 'https://addons.mozilla.org/firefox/addon/bare-bridge/'; // desktop only, like the listing

export function setup(icon, ua) {
  const fx = /Firefox\//.test(ua) && !/Android|Mobile/.test(ua);
  const amo = (text, cls = '') => `<a class="${cls}" href="${AMO}" target="_blank" rel="noopener noreferrer">${text}</a>`;
  return ['Set up Bare Bridge', `<p id="bridge-setup">Bare Bridge is a small extension that lets Bare search Amazon live and send your cart to Amazon, using your own browser. No account, no API key, no affiliate tags.</p>${fx ? `
    <ol class="transfer-steps"><li>${amo('Open Bare Bridge on Firefox Add-ons')} and select <strong>Add to Firefox</strong>.</li><li>Allow access to <code>amazon.com</code> if Firefox asks.</li><li>Come back here. Bare connects on its own (or reload).</li></ol>
    <div class="form-actions"><button class="button secondary" data-action="close-dialog">Not now</button>${amo(`Add to Firefox ${icon('external')}`, 'button accent')}</div>` : `
    <p>On Firefox? ${amo('Get Bare Bridge from Firefox Add-ons')}.</p>
    <ol class="transfer-steps">
      <li><a href="./bare-cart-helper.zip" download>Download Bare Bridge</a> and extract the ZIP.</li>
      <li>On desktop Chrome or Edge, open <code>chrome://extensions</code> or <code>edge://extensions</code>, turn on <strong>Developer mode</strong>, then select <strong>Load unpacked</strong>.</li>
      <li>Choose the extracted folder containing <code>manifest.json</code>, then reload Bare.</li>
    </ol>
    <p>Store listings for Chrome and Edge are coming soon. Until then, you can use <strong>View on Amazon</strong> beside each item.</p>
    <div class="form-actions"><button class="button" data-action="close-dialog">Done</button></div>`}`];
}

export const about = () => ['Shopping, with some space.', `<p>Bare is a small, independent client for Amazon US. No account, no API key, no ads, no affiliate tags.</p><div class="about-step"><h3>01 / Find something worth keeping</h3><p>With the free Bare Bridge extension, Bare searches Amazon live from your own browser and shows quiet, ad-free results. Without it, search on Amazon and add the product link here.</p></div><div class="about-step"><h3>02 / Make it yours</h3><p>Save products, organize them into lists, and add a note. Everything stays in this browser; clearing site data removes your saved items.</p></div><div class="about-step"><h3>03 / Finish on Amazon</h3><p>Bare Bridge sends your items and quantities to your Amazon cart. You can also open each listing and add it yourself. Review your Amazon cart before paying.</p></div><div class="form-actions"><button class="button" data-action="close-dialog">Got it</button></div>`];
