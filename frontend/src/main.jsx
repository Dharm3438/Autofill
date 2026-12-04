import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'
import { installNumberInputGuard } from './utils/numberInputGuard'

// Scroll wheel / arrow keys never change a number box (every page and form).
installNumberInputGuard()

createRoot(document.getElementById('root')).render(<App />)
