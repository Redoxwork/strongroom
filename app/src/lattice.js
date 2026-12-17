// The lattice: a grid of dots used as security print and as the live
// verification indicator for quantum-key actions.
const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export function latticeSvg({ cols = 32, rows = 5, gap = 12, r = 2.1, id = "" } = {}) {
  const w = (cols - 1) * gap + r * 2 + 2;
  const h = (rows - 1) * gap + r * 2 + 2;
  let dots = "";
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      // offset alternate rows: a skewed lattice, not a plain grid
      const ox = y % 2 ? gap / 2 : 0;
      if (y % 2 && x === cols - 1) continue;
      dots += `<circle cx="${(x * gap + ox + r + 1).toFixed(1)}" cy="${(y * gap + r + 1).toFixed(1)}" r="${r}"/>`;
    }
  }
  return `<svg class="lattice" ${id ? `id="${id}"` : ""} viewBox="0 0 ${w} ${h}" role="img" aria-label="Signature status" data-state="idle">${dots}</svg>`;
}

/** Drives one lattice through idle → verifying → verified/rejected. */
export function latticeController(svg) {
  const dots = [...svg.querySelectorAll("circle")];
  // fill order: a pseudo-random walk, so it reads as computation, not a progress bar
  const order = dots.map((_, i) => i).sort((a, b) => ((a * 7919) % 97) - ((b * 7919) % 97));
  let timer = null;
  const stop = () => { if (timer) clearInterval(timer); timer = null; };
  return {
    verifying() {
      stop();
      svg.dataset.state = "verifying";
      dots.forEach((d) => d.classList.remove("on"));
      if (reduced()) return;
      let i = 0;
      timer = setInterval(() => {
        if (i < order.length) dots[order[i++]].classList.add("on");
        else { dots.forEach((d) => d.classList.remove("on")); i = 0; }
      }, 28);
    },
    done(ok) {
      stop();
      dots.forEach((d) => d.classList.remove("on"));
      svg.dataset.state = ok ? "verified" : "rejected";
    },
    reset() {
      stop();
      dots.forEach((d) => d.classList.remove("on"));
      svg.dataset.state = "idle";
    },
  };
}
