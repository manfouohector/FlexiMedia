import type {Request, Response, NextFunction} from "express"

export default function sendMessage(message: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    res.status(200).json({sucess: true, message: message});
  };
}