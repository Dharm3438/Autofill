import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'
import { installNumberInputGuard } from './utils/numberInputGuard'
import { installChunkReload } from './utils/chunkReload'

// Scroll wheel / arrow keys never change a number box (every page and form).
installNumberInputGuard()
// After a deploy, a page whose code file is gone reloads once instead of going blank.
installChunkReload()

createRoot(document.getElementById('root')).render(<App />)
