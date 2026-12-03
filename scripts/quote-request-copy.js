const quotePages = new Set(['devis-assurance-immeuble', 'devis-pno-cno', 'devis-assurance-immeuble-en-ligne']);

function addContactInputModes(form) {
  const clean = form.replace(/<!-- quote-contact-modes:start -->[\s\S]*?<!-- quote-contact-modes:end -->/g, '');
  const label = /<label\b[^>]*>[^<]*<input\b[^>]*name="contact"[^>]*>\s*<\/label>/;
  if (!label.test(clean)) throw new Error('The quote contact input is missing');
  const modes = '<!-- quote-contact-modes:start --><div role="group" aria-label="Clavier de saisie" style="display:flex;gap:8px" data-contact-modes><button type="button" class="diagnostic-choice is-active" data-contact-mode="tel" aria-pressed="true">Téléphone</button><button type="button" class="diagnostic-choice" data-contact-mode="email" aria-pressed="false">Email</button></div><!-- quote-contact-modes:end -->';
  return clean.replace(label, value => modes + value.replace(/inputmode="[^"]*"/, 'inputmode="tel"'));
}

function addCoproprieteFormChoices(html) {
  const fields = {
    profile: [['syndic-professionnel', 'Syndic professionnel'], ['syndic-benevole', 'Syndic bénévole'], ['conseil-syndical', 'Conseil syndical']],
    need: [['copropriete', 'Assurance copropriété']],
    property_type: [['copropriete', 'Copropriété']]
  };
  return html.replace(/<form\b[^>]*id="lead-form"[^>]*>[\s\S]*?<\/form>/, form => {
    for (const [field, choices] of Object.entries(fields)) {
      form = form.replace(new RegExp(`<select\\b[^>]*name="${field}"[^>]*>[\\s\\S]*?<\\/select>`), select => {
        for (const [value, label] of choices) if (!select.includes(`value="${value}"`)) select = select.replace('</select>', `<option value="${value}">${label}</option></select>`);
        return select;
      });
    }
    return form;
  });
}

function addCoproprieteRoleChoices(block) {
  for (const [value, label] of [['syndic-benevole', 'Syndic bénévole'], ['conseil-syndical', 'Conseil syndical']]) {
    if (!block.includes(`data-step="profile" data-value="${value}"`)) {
      block = block.replace(/(<fieldset class="diagnostic-step">\s*<legend>Profil<\/legend>[\s\S]*?)(\s*<\/fieldset>)/, `$1\n        <button class="diagnostic-choice" type="button" data-diagnostic-option data-step="profile" data-value="${value}">${label}</button>$2`);
    }
  }
  return block.replace(/(data-step="profile" data-value="syndic-professionnel">)[\s\S]*?(<\/button>)/, '$1Syndic professionnel$2');
}

export function improveQuoteRequestCopy(html, slug) {
  if (!quotePages.has(slug)) return html;
  return addCoproprieteFormChoices(html)
    .replace(/<section\b[^>]*class="[^"]*\bpage-hero\b[^"]*"[^>]*>/, tag => {
      const style = tag.match(/\sstyle="([^"]*)"/);
      const declarations = (style?.[1] || '').split(';').filter(value => value.trim() && !/^\s*padding-top\s*:/i.test(value));
      const compact = ` style="${[...declarations, 'padding-top:24px'].join(';')}"`;
      return style ? tag.replace(style[0], compact) : tag.replace('>', compact + '>');
    })
    .replace(/<form\b[^>]*data-instant-callback-source="quote-inline-callback"[^>]*>[\s\S]*?<\/form>/, form => addContactInputModes(form)
      .replace(/(<button\b[^>]*type="submit"[^>]*>)[\s\S]*?(<\/button>)/, '$1Envoyer ma demande$2'))
    .replace(/<!-- ux-diagnostic:start -->[\s\S]*?<!-- ux-diagnostic:end -->/, block => addCoproprieteRoleChoices(block)
      .replace(/(<h2 id="diagnostic-title">)[\s\S]*?(<\/h2>)/, '$1Préciser votre besoin, si vous le souhaitez$2')
      .replace(/(<p class="large-copy">)[\s\S]*?(<\/p>)/, '$1Choisissez votre profil, le bien et votre priorité pour préparer le formulaire complet. Aucune demande n’est envoyée à cette étape.$2')
      .replace(/(<a\b[^>]*class="[^"]*\bdiagnostic-cta\b[^"]*"[^>]*>)[\s\S]*?(<\/a>)/, '$1Continuer vers le formulaire complet$2'))
    .replace(/<!-- ux-readiness:start -->[\s\S]*?<!-- ux-readiness:end -->/, block => block
      .replace(/(<p class="eyebrow dark">)[\s\S]*?(<\/p>)/, '$1Documents (facultatif)$2')
      .replace(/(<h2 id="readiness-title">)[\s\S]*?(<\/h2>)/, '$1Indiquez les éléments déjà disponibles$2')
      .replace(/(<p class="large-copy">)[\s\S]*?(<\/p>)/, '$1Cochez uniquement les éléments que vous avez sous la main. Vous pouvez demander un devis sans avoir réuni tous les documents.$2'))
    .replace(/<!-- ux-conversion-momentum:start -->[\s\S]*?<!-- ux-conversion-momentum:end -->/, block => block
      .replace(/(<p class="eyebrow dark">)[\s\S]*?(<\/p>)/, '$1Votre situation$2')
      .replace(/(<p class="large-copy">)[\s\S]*?(<\/p>)/, '$1Choisissez une demande pour un lot, un immeuble ou la relecture de votre contrat.$2'));
}
