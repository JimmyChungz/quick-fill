/** Explicit, temporary viewing only. Never copies or stores the input value. */
export function bindPasswordVisibility(input: HTMLInputElement, button: HTMLButtonElement, label = '主密码'): () => void {
  const mask = () => {
    input.type = 'password';
    button.setAttribute('aria-pressed', 'false');
    button.setAttribute('aria-label', `显示${label}`);
    button.title = `查看${label}（继续输入时自动隐藏）`;
  };
  mask();
  button.addEventListener('click', () => {
    if (input.disabled || button.disabled) return;
    if (input.type === 'text') mask();
    else {
      input.type = 'text';
      button.setAttribute('aria-pressed', 'true');
      button.setAttribute('aria-label', `隐藏${label}`);
      button.title = `隐藏${label}`;
    }
    input.focus({preventScroll: true});
  });
  for (const event of ['beforeinput', 'input', 'paste', 'drop', 'compositionstart', 'change'])
    input.addEventListener(event, mask);
  // The toggle itself takes focus before click. Keep the state intact
  // across that transition so a second click hides the password.
  input.addEventListener('blur', event => { if (event.relatedTarget !== button) mask(); });
  button.addEventListener('blur', event => { if (event.relatedTarget !== input) mask(); });
  input.form?.addEventListener('submit', mask, true);
  window.addEventListener('blur', mask);
  window.addEventListener('pagehide', mask);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') mask(); });
  return mask;
}
