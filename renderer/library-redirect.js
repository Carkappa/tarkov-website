// The library runs inside the map page (an in-page panel that shares its state).
// Opened on its own, send the visitor to the map page with the library open.
if (window.top === window) {
  location.replace('index.html#library' + (location.hash ? '&' + location.hash.slice(1) : ''));
}
