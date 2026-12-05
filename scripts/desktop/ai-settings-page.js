const form = document.querySelector('form');
const status = document.querySelector('.status');
const save = form.querySelector('[type="submit"]');
const key = form.elements.key;
document.getElementById('cancel').addEventListener('click', () => window.close());
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !save.disabled) window.close();
});

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (save.disabled) return;
  save.disabled = true;
  status.textContent = '';
  try {
    status.textContent = await window.studioAI.save(form.elements.model.value.trim(), key.value.trim());
  } catch {
    status.textContent = 'Could not save AI settings.';
  } finally {
    key.value = '';
    save.disabled = false;
  }
});
