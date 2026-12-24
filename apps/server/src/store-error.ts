/** Database errors are also used below vault initialization. Importing the
 * store from the database adapter would load the schema before revisions exist. */
export class StoreError extends Error { constructor(message:string, public statusCode=400, options?:ErrorOptions) {super(message,options);} }
