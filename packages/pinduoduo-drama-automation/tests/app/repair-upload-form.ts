export function uploadForm(failed: boolean, changeRequest: string) {
  return `<meta charset="utf-8">
    <input type="file" multiple accept=".mp4" data-testid="beast-core-upload-input">
    <main id="cards"></main>
    <div id="menu" data-testid="beast-core-portal" hidden>
      <button data-value="2">第二种声明</button>
      <button data-value="1">含AI生成内容</button>
    </div>
    <button id="publish">一键发布</button>
    <button id="agree" hidden>同意并发布</button>
    <script>
      let active, uploads = 0, clicks = 0, attempts = 0, lastClick = 0;
      document.querySelector('input[type=file]').onchange = function() {
        uploads++;
        for (const [index, file] of Array.from(this.files).entries()) {
          const card = document.createElement("div");
          card.innerHTML = '<p></p><span>视频上传成功</span><div contenteditable="true"></div>' +
            '<div data-testid="beast-core-select"><input data-testid="beast-core-select-htmlInput" readonly>' +
            '<button data-testid="beast-core-select-header">选择声明</button></div>';
          card.querySelector("p").innerText = "文件名：" + file.name;
          if (${failed} && index === 1) card.querySelector("span").innerText = "视频上传失败";
          card.querySelector("button").onclick = () => { active = card; menu.hidden = false; };
          cards.appendChild(card);
        }
      };
      menu.onclick = ({ target }) => {
        active.querySelector("input").value = target.innerText;
        active.dataset.choice = target.dataset.value;
        menu.hidden = true;
      };
      publish.onclick = () => { clicks++; setTimeout(() => { agree.hidden = false; }, 350); };
      agree.onclick = () => {
        lastClick = Date.now();
        const request = { uid: "123", feeds: Array.from(cards.children, (card, i) => ({
          vid: "video-" + i,
          desc: card.querySelector("[contenteditable]").innerText,
          anchorDeclarationType: Number(card.dataset.choice),
        })) };
        const send = () => {
          attempts++;
          fetch("/mms/backbone/mcn/video/publish", {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request)
          }).catch(() => {});
        };
        ${changeRequest}
        send();
      };
    </script>`;
}
