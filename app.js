const $ = (id) => document.getElementById(id);
const token = () => $("token").value.trim();
async function api(url, options = {}) {
  const headers = { Authorization: `Bearer ${token()}`, ...(options.headers || {}) };
  const response = await fetch(url, { ...options, headers });
  const type = response.headers.get("content-type") || "";
  const body = type.includes("application/json") ? await response.json() : await response.text();
  if (!response.ok) throw new Error(typeof body === "string" ? body : body.error || response.statusText);
  return body;
}
function status(value) { $("status").textContent = typeof value === "string" ? value : JSON.stringify(value, null, 2); }
async function refresh() {
  try {
    const projects = await api("/api/projects");
    $("projects").innerHTML = "";
    if (!projects.length) $("projects").textContent = "Todavía no hay proyectos.";
    for (const project of projects) {
      const item = document.createElement("div");
      item.className = "project";
      const title = document.createElement("strong"); title.textContent = project.name;
      const detail = document.createElement("small");
      detail.textContent = `${project.id} · ${project.fileCount} archivos · ${project.totalBytes} bytes`;
      const download = document.createElement("button"); download.className = "secondary"; download.textContent = "Descargar ZIP";
      download.onclick = async () => {
        try {
          const response = await fetch(`/api/projects/${encodeURIComponent(project.id)}/export`, { headers: { Authorization: `Bearer ${token()}` } });
          if (!response.ok) throw new Error(await response.text());
          const blob = await response.blob(); const url = URL.createObjectURL(blob);
          const a = document.createElement("a"); a.href = url; a.download = `${project.name}.zip`; a.click(); URL.revokeObjectURL(url);
        } catch (e) { status(e.message); }
      };
      item.append(title, detail, document.createElement("br"), download);
      $("projects").append(item);
    }
    status(`Se encontraron ${projects.length} proyectos.`);
  } catch (e) { status(e.message); }
}
$("refresh").onclick = refresh;
$("upload").onclick = async () => {
  const file = $("zip").files[0];
  if (!file) return status("Selecciona un ZIP.");
  try {
    const project = await api("/api/projects", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: $("name").value, description: $("description").value }) });
    const form = new FormData(); form.append("file", file);
    const imported = await api(`/api/projects/${encodeURIComponent(project.id)}/upload`, { method: "POST", body: form });
    status({ message: "Proyecto importado", project: imported });
    await refresh();
  } catch (e) { status(e.message); }
};
