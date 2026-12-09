// One value per key kept across reloads in IndexedDB: a staged upload is too
// large for localStorage and must outlive the tab that started it.
const run = (mode, call) => new Promise((resolve, reject) => {
  const open = indexedDB.open("inscribe-codes", 1);
  open.onupgradeneeded = () => open.result.createObjectStore("kept");
  open.onerror = () => reject(open.error);
  open.onsuccess = () => {
    const tx = open.result.transaction("kept", mode), request = call(tx.objectStore("kept"));
    tx.oncomplete = () => { open.result.close(); resolve(request.result); };
    tx.onerror = () => { open.result.close(); reject(tx.error); };
  };
});

export const keep = (key, value) => run("readwrite", (store) => store.put(value, key));
export const kept = (key) => run("readonly", (store) => store.get(key));
export const drop = (key) => run("readwrite", (store) => store.delete(key));
