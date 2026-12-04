const previews = new Map();

const contents = document.querySelector("aside > details");
if (contents && window.matchMedia("(max-width: 800px)").matches) {
  contents.open = false;
}

function revealLinkedNotes() {
  let id;
  try {
    id = decodeURIComponent(window.location.hash.slice(1));
  } catch {
    return;
  }

  const target = document.getElementById(id);
  const notes = target?.closest("details.reading-notes");
  if (!notes || notes.open) return;

  notes.open = true;
  requestAnimationFrame(() => target.scrollIntoView());
}

revealLinkedNotes();
window.addEventListener("hashchange", revealLinkedNotes);

function attachPreview(container, fileUrl, selected) {
  container.querySelector(".local-pdf").replaceChildren();
  const disclosure = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = "展开本机 PDF 原页";
  disclosure.append(summary);
  function load() {
    if (!disclosure.open || disclosure.querySelector("iframe")) return;
    const frame = document.createElement("iframe");
    frame.src = fileUrl + "#page=" + container.dataset.page;
    frame.title = container.querySelector("strong").textContent;
    disclosure.append(frame);
  }
  disclosure.addEventListener("toggle", load);
  container.querySelector(".local-pdf").append(disclosure);
  disclosure.open = selected;
  load();
}

for (const container of document.querySelectorAll(".original-page")) {
  const input = container.querySelector(".source-pdf-input");
  if (!input) continue;
  const button = container.querySelector(".open-source-pdf");
  button.addEventListener("click", () => input.click());
  input.addEventListener("change", () => {
    const file = input.files[0];
    if (!file) return;
    const doc = container.dataset.doc;
    const oldUrl = previews.get(doc);
    const fileUrl = URL.createObjectURL(new Blob([file], { type: "application/pdf" }));
    previews.set(doc, fileUrl);
    for (const related of document.querySelectorAll(".original-page")) {
      if (related.dataset.doc !== doc) continue;
      attachPreview(related, fileUrl, related === container);
      related.querySelector(".open-source-pdf").textContent = "更换本机 PDF";
    }
    if (oldUrl) URL.revokeObjectURL(oldUrl);
  });
}
window.addEventListener("pagehide", (event) => {
  if (!event.persisted) for (const url of previews.values()) URL.revokeObjectURL(url);
});
