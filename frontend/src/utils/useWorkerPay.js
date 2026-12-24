import { createContext, useContext } from 'react'

// Opens the Worker payments window over whatever page is showing. From any
// component inside the app layout:
//   const openWorkerPay = useWorkerPay()
//   openWorkerPay()                            every worker
//   openWorkerPay({ workerId })                one worker's account
//   openWorkerPay({ workerId, pay: true })     the payment form
// Show the button only with PERM.WORKER_PAYMENTS_RECORD. To place the whole
// thing inside a page instead, render <WorkerPayPanel />.
export const WorkerPayContext = createContext(() => {})
export const useWorkerPay = () => useContext(WorkerPayContext)
