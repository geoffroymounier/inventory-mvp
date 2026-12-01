INSERT INTO container(id,kind,label) VALUES
 ('BENCH','bench','Bench'),('I2','instrument','Instrument 2'),('T1','tube','Tube 1'),('T2','tube','Tube 2');
INSERT INTO material(id,name,category,stock_unit) VALUES ('X','Example material','reference','µL');
INSERT INTO supplier VALUES ('SUP','Example supplier');
INSERT INTO receipt(id,supplier_id,delivery_ref,received_at) VALUES ('R1','SUP','DEL1',CURRENT_TIMESTAMP);
INSERT INTO lot(id,material_id,origin,supplier_id,supplier_lot_ref) VALUES ('L42','X','purchased','SUP','batch-42');
INSERT INTO certificate VALUES ('C1','L42','example-certificate-42');
INSERT INTO experiment VALUES ('X8','Measurement','running');
INSERT INTO step_run(id,experiment_id,step_name,started_at) VALUES ('S3','X8','Measurement',CURRENT_TIMESTAMP);
INSERT INTO step_run_container VALUES ('S3','T1'),('S3','T2');
INSERT INTO inventory_event(id,kind,actor_id,occurred_at,event_order,moved_container_id,to_parent_id)
 VALUES ('P1','place','demo',CURRENT_TIMESTAMP,1,'T1','BENCH'),('P2','place','demo',CURRENT_TIMESTAMP,2,'T2','BENCH');
INSERT INTO inventory_event(id,kind,receipt_id,actor_id,occurred_at,event_order)
 VALUES ('E1','receive','R1','demo',CURRENT_TIMESTAMP,3);
INSERT INTO stock_entry VALUES ('E1',1,'L42','T1',100);
INSERT INTO inventory_event(id,kind,actor_id,occurred_at,event_order) VALUES ('Q1','qc','demo',CURRENT_TIMESTAMP,4);
INSERT INTO qc_decision VALUES ('Q1','L42','passed','Example incoming check');
