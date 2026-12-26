// An empty note confirms the action. Cancel explicitly returns null.
export async function requestReview(id, status, ask, send) {
  const note = ask(status === 'accepted' ? 'Acceptance note (optional)' : 'Why is this rejected?');
  if (note === null) return false;
  await send('/api/submissions/' + id, {
    method: 'PATCH',
    body: JSON.stringify({ status, reviewer_note: note }),
  });
  return true;
}
