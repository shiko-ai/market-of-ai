const code = new URLSearchParams(location.search).get('code')
const button = document.querySelector('#accept')
const status = document.querySelector('#status')

async function accept() {
  const response = await fetch('/api/invites/accept?code=' + code, { method: 'POST' })
  if (response.ok) {
    status.textContent = '已加入'
  } else {
    status.textContent = '暂时无法接受邀请'
    if (response.status === 410) setTimeout(accept, 100)
  }
}
button.addEventListener('click', accept)
