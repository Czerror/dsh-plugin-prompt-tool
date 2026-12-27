import type { ComponentPropsWithRef } from 'react'
import styles from './controls.module.css'

export function StatusBar({ kind, ...props }: ComponentPropsWithRef<'p'> & { kind: 'ok' | 'error' }) {
  return <p role="status" {...props} className={styles.statusBar} data-kind={kind} />
}
