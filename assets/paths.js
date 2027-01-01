(() => {
  function showTrack() {
    if (!location.hash.startsWith('#track-')) return;
    const track = document.getElementById(location.hash.slice(1));
    if (track instanceof HTMLDetailsElement) track.open = true;
  }
  showTrack();
  window.addEventListener('hashchange', showTrack);
})();
