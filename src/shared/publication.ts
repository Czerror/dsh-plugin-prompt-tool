export interface PublicationFields {
  persisted?: true
  publicationPending?: boolean
  publicationError?: string
}

export interface PublicationFailure {
  moduleId?: string
  message: string
  at: number
}

export interface PublicationState extends PublicationFields {
  persisted: true
  publicationPending: boolean
}

export function published(error?: string): PublicationState {
  return error === undefined
    ? { persisted: true, publicationPending: false }
    : { persisted: true, publicationPending: true, publicationError: error }
}

export function readPublication(value: PublicationFields | undefined): { pending: boolean; error?: string } {
  const error = value?.publicationError
  return {
    pending: value?.publicationPending === true || error !== undefined,
    ...(error === undefined ? {} : { error }),
  }
}
