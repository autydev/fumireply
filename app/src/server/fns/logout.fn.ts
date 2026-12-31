import { createServerFn } from '@tanstack/react-start'
import { performLogout } from './logout.server'

export const logoutFn = createServerFn({ method: 'POST' }).handler(() => performLogout())
